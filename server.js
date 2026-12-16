// سيرفر بث شبرابيل نيوز
// المذيع (من التطبيق) بيبعت صوت MP3 على /ws  –  والمستمعين بيسمعوا من /live
const http = require("http");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8788;
const FIREBASE_PROJECT = process.env.FIREBASE_PROJECT || "shopra-news-radio";
const DJ_EMAIL = (process.env.DJ_EMAIL || "dj@shobarabeel.com").toLowerCase();
const MAX_LISTENERS = +(process.env.MAX_LISTENERS || 400);
const DEV_NO_AUTH = process.env.DEV_NO_AUTH === "1";   // للتجربة المحلية فقط

const b64u = s => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
let jwks = null, jwksAt = 0;
async function getKeys() {
  if (jwks && Date.now() - jwksAt < 3600e3) return jwks;
  const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
  jwks = (await r.json()).keys; jwksAt = Date.now();
  return jwks;
}
// التحقق إن التوكن من Firebase وإنه بتاع المذيع بس
async function verifyDj(token, keysFn = getKeys) {
  try {
    const [h, p, sig] = String(token || "").split(".");
    if (!h || !p || !sig) return false;
    const head = JSON.parse(b64u(h).toString()), pay = JSON.parse(b64u(p).toString());
    const now = Date.now() / 1000;
    if (head.alg !== "RS256") return false;
    if (pay.aud !== FIREBASE_PROJECT || pay.iss !== "https://securetoken.google.com/" + FIREBASE_PROJECT) return false;
    if (!pay.sub || pay.exp < now || pay.iat > now + 300) return false;
    if (String(pay.email || "").toLowerCase() !== DJ_EMAIL) return false;
    const jwk = (await keysFn()).find(k => k.kid === head.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(sig), new TextEncoder().encode(h + "." + p));
  } catch (e) { return false; }
}

const listeners = new Set();
let recent = [], recentBytes = 0, dj = null;

function broadcast(chunk) {
  recent.push(chunk); recentBytes += chunk.length;
  while (recentBytes > 16000 && recent.length > 1) recentBytes -= recent.shift().length;   // آخر ~3 ثواني
  for (const res of listeners) {
    if (res.writableLength > 400000) { try { res.destroy() } catch (e) {} listeners.delete(res); continue; }   // مستمع بطيء جداً
    try { res.write(chunk) } catch (e) { listeners.delete(res) }
  }
}

const cors = { "access-control-allow-origin": "*", "cache-control": "no-store, no-transform" };
const server = http.createServer((req, res) => {
  const path = req.url.split("?")[0];
  if (req.method === "OPTIONS") { res.writeHead(204, { ...cors, "access-control-allow-headers": "*" }); return res.end(); }
  if (path === "/live") {
    if (listeners.size >= MAX_LISTENERS) { res.writeHead(503, cors); return res.end("full"); }
    res.writeHead(200, { ...cors, "content-type": "audio/mpeg", "x-content-type-options": "nosniff", "accept-ranges": "none", "icy-name": "Shobarabeel News" });
    for (const c of recent) res.write(c);
    listeners.add(res);
    req.on("close", () => listeners.delete(res));
    return;
  }
  if (path === "/status" || path === "/") {
    res.writeHead(200, { ...cors, "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, dj: !!dj, listeners: listeners.size }));
  }
  res.writeHead(404, cors); res.end("not found");
});
server.keepAliveTimeout = 0;

const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
server.on("upgrade", async (req, socket, head) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname !== "/ws") return socket.destroy();
  const ok = DEV_NO_AUTH || await verifyDj(u.searchParams.get("token"));
  if (!ok) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, ws => {
    if (dj) { try { dj.close(1000, "replaced") } catch (e) {} }
    dj = ws;
    ws.on("message", (data, isBinary) => { if (dj === ws && isBinary) broadcast(Buffer.from(data)); });
    const gone = () => { if (dj === ws) dj = null; };
    ws.on("close", gone); ws.on("error", gone);
  });
});

// نبض خفيف للمذيع عشان الاتصال ما يتقفلش من الوسطاء
setInterval(() => { if (dj && dj.readyState === 1) try { dj.ping() } catch (e) {} }, 25000).unref();

if (require.main === module) server.listen(PORT, () => console.log("Radio server on port " + PORT));
module.exports = { verifyDj, server, setProject() {} };
