// سيرفر بث شبرابيل نيوز
// المذيع بيبعت MP3 على /ws (بتوكن Firebase بتاعه) والمستمعين بيسمعوا من /live
const http = require("http");
const { WebSocketServer } = require("ws");
const { createRemoteJWKSet, jwtVerify } = require("jose");

const PORT = process.env.PORT || 10000;
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "shopra-news-radio";
const DJ_EMAIL = (process.env.DJ_EMAIL || "dj@shobarabeel.com").toLowerCase();
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*"; // الأفضل تحط دومين التطبيق بتاعك هنا
const MAX_LISTENERS = parseInt(process.env.MAX_LISTENERS || "300", 10);
const MAX_BACKLOG = 512 * 1024;      // لو مستمع نتّه بطيء جداً بنفصله عشان ما يتقلش السيرفر
const PREROLL_BYTES = 40 * 1024;     // آخر ~7 ثواني بنبعتها للمستمع الجديد: بتعمل مخزن صوت بيمنع التقطيع
const DJ_GONE_MS = 30 * 1000;        // لو المذيع غاب أكتر من 30 ثانية نقفل على المستمعين

const JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

const listeners = new Set();
let dj = null;                 // اتصال المذيع الحالي
let preroll = Buffer.alloc(0);
let goneTimer = null;
let recent = Buffer.alloc(0);   // آخر ~30 ثانية للتشخيص (/last.mp3)
// قياس البث الواصل من المذيع (للتشخيص): بيتحدّث كل 10 ثواني
const stat = { bytes: 0, last: 0, maxGap: 0, kbps: 0, gap: 0 };

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
}

async function verifyDj(token) {
  const { payload } = await jwtVerify(token, JWKS, {
    issuer: "https://securetoken.google.com/" + PROJECT_ID,
    audience: PROJECT_ID,
  });
  const email = String(payload.email || "").toLowerCase();
  if (email !== DJ_EMAIL) throw new Error("not the DJ");
  return payload;
}

function dropListener(res) {
  listeners.delete(res);
  try { res.end(); } catch (_) {}
}

function broadcast(chunk) {
  const now = Date.now();
  if (stat.last) stat.maxGap = Math.max(stat.maxGap, now - stat.last);
  stat.last = now; stat.bytes += chunk.length;
  recent = Buffer.concat([recent, chunk]); if (recent.length > 192 * 1024) recent = recent.subarray(recent.length - 192 * 1024);
  preroll = Buffer.concat([preroll, chunk]);
  if (preroll.length > PREROLL_BYTES) preroll = preroll.subarray(preroll.length - PREROLL_BYTES);
  for (const res of listeners) {
    if (res.writableLength > MAX_BACKLOG) { res.destroy(); listeners.delete(res); continue; }
    res.write(chunk);
  }
}

const server = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  cors(res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  if (path === "/status" || path === "/") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify({ app: "shobarabeel-radio", ok: true, live: !!dj, listeners: listeners.size, inKbps: stat.kbps, maxGapMs: stat.gap }));
  }

  if (path === "/last.mp3") {
    res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store", "Content-Disposition": "attachment; filename=last.mp3" });
    return res.end(recent);
  }

  if (path === "/live") {
    if (!dj) { res.writeHead(404, { "Cache-Control": "no-store" }); return res.end("not live"); }
    if (listeners.size >= MAX_LISTENERS) { res.writeHead(503, { "Retry-After": "10" }); return res.end("full"); }
    res.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Accept-Ranges": "none",
      "X-Content-Type-Options": "nosniff",
      "icy-name": "Shobarabeel News",
      "Cache-Control": "no-cache, no-store",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.socket && res.socket.setNoDelay(true);
    if (preroll.length) res.write(preroll);
    listeners.add(res);
    req.on("close", () => listeners.delete(res));
    return;
  }

  res.writeHead(404); res.end("not found");
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

server.on("upgrade", async (req, socket, head) => {
  try {
    const u = new URL(req.url, "http://x");
    if (u.pathname !== "/ws") throw new Error("bad path");
    await verifyDj(u.searchParams.get("token") || "");
    wss.handleUpgrade(req, socket, head, (ws) => onDj(ws));
  } catch (e) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
  }
});

function onDj(ws) {
  if (dj && dj !== ws) { try { dj.close(4000, "replaced"); } catch (_) {} }
  dj = ws;
  clearTimeout(goneTimer);
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (data, isBinary) => { if (isBinary && dj === ws) broadcast(Buffer.from(data)); });
  ws.on("close", () => {
    if (dj !== ws) return;
    dj = null;
    goneTimer = setTimeout(() => {
      if (dj) return;
      preroll = Buffer.alloc(0);
      for (const r of [...listeners]) dropListener(r);
    }, DJ_GONE_MS);
  });
  ws.on("error", () => {});
}

setInterval(() => {
  stat.kbps = Math.round(stat.bytes * 8 / 10 / 1000); stat.gap = stat.maxGap;
  if (dj) console.log("in=" + stat.kbps + "kbps maxGap=" + stat.gap + "ms listeners=" + listeners.size);
  stat.bytes = 0; stat.maxGap = 0;
}, 10000);

// نبض كل 25 ثانية: بيمنع Render من قفل الاتصال وبيكتشف المذيع لو النت فصل
setInterval(() => {
  if (!dj) return;
  if (!dj.isAlive) return dj.terminate();
  dj.isAlive = false;
  try { dj.ping(); } catch (_) {}
}, 25000);

server.keepAliveTimeout = 0;
server.requestTimeout = 0;
server.listen(PORT, () => console.log("radio-server listening on " + PORT));
