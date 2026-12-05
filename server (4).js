// Black God Hub - เซิร์ฟเวอร์ (Node.js ล้วน ไม่ต้องติดตั้งแพ็กเกจเพิ่ม)
// ใช้บน GitHub + Render: เสิร์ฟหน้าเว็บ index.html และ API ในตัวเดียว
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const CODE_TTL = 5 * 60 * 1000;      // รหัสใช้ยืนยันได้ภายใน 5 นาที
const MAX_FAILS = 8;                 // กรอกรหัสผิดได้กี่ครั้งต่อ IP
const FAIL_WINDOW = 10 * 60 * 1000;

const sessions = new Map();          // code -> { created, verified, token, state, queue, lastSeen, ip }
const fails = new Map();             // ip -> { n, t }

const send = (res, obj, status = 200) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
};
const clientIp = (req) =>
  req.headers["cf-connecting-ip"] ||
  String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
  req.socket.remoteAddress || "x";

function sweep() {
  const now = Date.now();
  for (const [c, s] of sessions) {
    const dead = s.verified ? now - s.lastSeen > 10 * 60 * 1000 : now - s.created > CODE_TTL + 60000;
    if (dead) sessions.delete(c);
  }
  for (const [ip, f] of fails) if (now - f.t > FAIL_WINDOW) fails.delete(ip);
}
setInterval(sweep, 30000);

function newCode() {
  for (let i = 0; i < 50; i++) {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    if (!sessions.has(code)) return code;
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 200000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}

async function api(req, res, p, url) {
  const body = req.method === "POST" ? await readBody(req) : {};
  const now = Date.now();
  const ip = clientIp(req);

  // เกม: ขอรหัสใหม่
  if (p === "/api/register") {
    const code = newCode();
    if (!code) return send(res, { ok: false }, 503);
    sessions.set(code, { created: now, verified: false, token: null, state: {}, queue: [], lastSeen: now, ip });
    return send(res, { ok: true, code, expiresIn: CODE_TTL / 1000 });
  }

  // เว็บ: หารหัสที่เพิ่งรันจากเน็ตเดียวกัน (เจอเฉพาะตอนมีรหัสรออยู่ตัวเดียวจาก IP นี้)
  if (p === "/api/auto") {
    const hits = [...sessions].filter(([, s]) => !s.verified && s.ip === ip && now - s.created <= CODE_TTL);
    return send(res, hits.length === 1 ? { ok: true, code: hits[0][0] } : { ok: false });
  }

  // เกม: ปิดกล่องรหัสก่อนยืนยัน = ยกเลิกรหัส
  if (p === "/api/cancel") {
    const c = url.searchParams.get("code") || "";
    const s = sessions.get(c);
    if (s && !s.verified) sessions.delete(c);
    return send(res, { ok: true });
  }

  // เกม: เช็กว่าเว็บยืนยันแล้วหรือยัง
  if (p === "/api/status") {
    const s = sessions.get(url.searchParams.get("code") || "");
    return send(res, { ok: !!s, verified: !!(s && s.verified) });
  }

  // เกม: ดึงคำสั่งจากเว็บ
  if (p === "/api/poll") {
    const s = sessions.get(url.searchParams.get("code") || "");
    if (!s) return send(res, { ok: false });
    s.lastSeen = now;
    return send(res, { ok: true, commands: s.queue.splice(0) });
  }

  // เกม: รายงานสถานะ
  if (p === "/api/report") {
    const s = sessions.get(String(body.code || ""));
    if (!s) return send(res, { ok: false });
    s.lastSeen = now;
    if (body.state && typeof body.state === "object") s.state = body.state;
    return send(res, { ok: true });
  }

  // เว็บ: ยืนยันรหัส 6 หลัก
  if (p === "/api/verify") {
    const f = fails.get(ip) || { n: 0, t: now };
    if (f.n >= MAX_FAILS) return send(res, { ok: false, error: "ลองผิดหลายครั้งเกินไป รอสักครู่แล้วลองใหม่" }, 429);
    const code = String(body.code || "");
    const s = /^\d{6}$/.test(code) ? sessions.get(code) : null;
    if (!s) { fails.set(ip, { n: f.n + 1, t: f.t }); return send(res, { ok: false, error: "รหัสไม่ถูกต้อง" }, 401); }
    if (!s.verified && now - s.created > CODE_TTL) {
      sessions.delete(code);
      return send(res, { ok: false, error: "รหัสหมดอายุแล้ว (เกิน 5 นาที) รันสคริปต์ในเกมใหม่" }, 410);
    }
    if (s.verified) { fails.set(ip, { n: f.n + 1, t: f.t }); return send(res, { ok: false, error: "รหัสนี้ถูกใช้ยืนยันไปแล้ว" }, 409); }
    s.verified = true;
    s.token = crypto.randomUUID();
    fails.delete(ip);
    return send(res, { ok: true, token: s.token });
  }

  // เว็บ: ดูสถานะ / ส่งคำสั่ง (ต้องมี token)
  if (p === "/api/state" || p === "/api/command") {
    const token = req.headers["x-token"] || "";
    let s = null;
    for (const v of sessions.values()) if (v.verified && v.token === token) s = v;
    if (!s) return send(res, { ok: false, error: "เซสชันหมดอายุ" }, 401);
    if (p === "/api/state") return send(res, { ok: true, online: now - s.lastSeen < 8000, state: s.state });
    if (typeof body.key !== "string") return send(res, { ok: false }, 400);
    s.queue.push({ key: body.key, value: body.value });
    if (s.queue.length > 50) s.queue.shift();
    return send(res, { ok: true });
  }

  return send(res, { ok: false }, 404);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const p = url.pathname;
    if (p === "/healthz") { res.writeHead(200); return res.end("ok"); }
    if (p.startsWith("/api/")) return await api(req, res, p, url);
    // หน้าเว็บ
    fs.readFile(path.join(__dirname, "index.html"), (err, data) => {
      if (err) { res.writeHead(500); return res.end("index.html not found"); }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(data);
    });
  } catch (e) {
    send(res, { ok: false }, 500);
  }
});
server.listen(PORT, () => console.log("BGH server on port " + PORT));
