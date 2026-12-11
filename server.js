const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

/* Đọc file .env cạnh server.js (không cần cài thêm thư viện) */
try {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const PORT = process.env.PORT || 3001;
const DATA_DIR = process.env.DATA_DIR || __dirname;   // đổi thư mục lưu dữ liệu nếu gắn ổ đĩa trên Render
const DB_FILE = path.join(DATA_DIR, "users.json");
const SITE_FILE = path.join(DATA_DIR, "site.json");
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const loadSite = () => { try { return JSON.parse(fs.readFileSync(SITE_FILE, "utf8")); } catch { return {}; } };
const saveSite = (s) => { s.v = Date.now(); fs.writeFileSync(SITE_FILE + ".tmp", JSON.stringify(s)); fs.renameSync(SITE_FILE + ".tmp", SITE_FILE); return s.v; };
const SECRET_FILE = path.join(DATA_DIR, ".secret");

/* Khóa bí mật ký token: ưu tiên biến môi trường JWT_SECRET, không có thì tự tạo 1 lần rồi lưu lại */
let SECRET = process.env.JWT_SECRET;
if (!SECRET) {
  try { SECRET = fs.readFileSync(SECRET_FILE, "utf8"); }
  catch { SECRET = crypto.randomBytes(48).toString("hex"); fs.writeFileSync(SECRET_FILE, SECRET); }
}

/* "Database" đơn giản bằng file JSON */
const loadUsers = () => { try { return JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch { return []; } };
const saveUsers = (u) => { fs.writeFileSync(DB_FILE + ".tmp", JSON.stringify(u, null, 2)); fs.renameSync(DB_FILE + ".tmp", DB_FILE); };

const pub = (u) => ({ id: u.id, username: u.username, name: u.name });
const sign = (u) => jwt.sign({ id: u.id, username: u.username }, SECRET, { expiresIn: "7d" });
const DUMMY_HASH = bcrypt.hashSync("dummy-password", 10);

/* Giới hạn số lần thử đăng nhập/đăng ký: 20 lần / 15 phút / IP */
const hits = new Map();
function limiter(req, res, next) {
  const now = Date.now();
  const arr = (hits.get(req.ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (arr.length >= 20) return res.status(429).json({ error: "many" });
  arr.push(now); hits.set(req.ip, arr); next();
}

/* Chỉ cần đăng nhập là được sửa nội dung (không phân quyền admin) */
function auth(req, res, next) {
  const h = req.headers.authorization || "";
  try {
    req.auth = jwt.verify(h.replace(/^Bearer /, ""), SECRET);
    next();
  } catch { res.status(401).json({ error: "auth" }); }
}

const app = express();
app.set("trust proxy", 1);   // Render đặt proxy phía trước: lấy đúng IP từng người dùng
const smallJson = express.json({ limit: "200kb" });
app.use((req, res, next) => (req.path === "/api/ai" ? next() : smallJson(req, res, next)));  // /api/ai nhận cả ghi âm

/* CORS: để mở file index.html trực tiếp vẫn gọi được API */
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

/* Đăng ký */
app.post("/api/register", limiter, (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const name = String(req.body.name || "").trim().slice(0, 40) || username;

  if (!/^[a-zA-Z0-9_.]{3,20}$/.test(username)) return res.status(400).json({ error: "user_fmt" });
  if (password.length < 6 || password.length > 100) return res.status(400).json({ error: "pass_short" });

  const users = loadUsers();
  if (users.some((u) => u.username.toLowerCase() === username.toLowerCase()))
    return res.status(409).json({ error: "exists" });

  const user = {
    id: crypto.randomUUID(),
    username, name,
    hash: bcrypt.hashSync(password, 10),
    createdAt: new Date().toISOString()
  };
  users.push(user);
  saveUsers(users);
  res.json({ token: sign(user), user: pub(user) });
});

/* Đăng nhập */
app.post("/api/login", limiter, (req, res) => {
  const username = String(req.body.username || "").trim().toLowerCase();
  const password = String(req.body.password || "");
  const user = loadUsers().find((u) => u.username.toLowerCase() === username);
  const ok = bcrypt.compareSync(password, user ? user.hash : DUMMY_HASH);
  if (!user || !ok) return res.status(401).json({ error: "cred" });
  res.json({ token: sign(user), user: pub(user) });
});

/* Kiểm tra token còn hiệu lực + lấy thông tin người dùng */
app.get("/api/me", auth, (req, res) => {
  const user = loadUsers().find((u) => u.id === req.auth.id);
  if (!user) return res.status(401).json({ error: "auth" });
  res.json({ user: pub(user) });
});

/* ===== TRỢ LÝ AI (Gemini): API key chỉ nằm ở server, trình duyệt không bao giờ thấy ===== */
const AI_KEY = process.env.GEMINI_API_KEY || "";                    // key cho phần điều khiển
const AI_CHAT_KEY = process.env.GEMINI_API_KEY_CHAT || AI_KEY;      // key riêng cho chat ở trang chủ
const AI_MODELS = [...new Set([process.env.GEMINI_MODEL || "gemini-3.5-flash-lite", "gemini-3.8-flash"])];
const AI_CMDS = ["pump:ON", "pump:OFF", "pump:AUTO", "servo:OPEN", "servo:CLOSE", "servo:TOGGLE",
                 "led:RED", "led:YELLOW", "led:BLUE", "led:AUTO"];

/* 20 câu / phút / tài khoản để không cháy hạn mức */
const aiHits = new Map();
function aiLimiter(req, res, next) {
  const now = Date.now();
  const arr = (aiHits.get(req.auth.id) || []).filter((t) => now - t < 60 * 1000);
  if (arr.length >= 20) return res.status(429).json({ error: "ai_many" });
  arr.push(now); aiHits.set(req.auth.id, arr); next();
}

function aiPrompt(control, lang, state) {
  const base = "Bạn là trợ lý AI của ứng dụng ESP32 Hub (vườn thông minh). " +
    "Bây giờ là " + new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" }) + " (giờ Việt Nam). " +
    "Trả lời bằng ngôn ngữ người dùng đang dùng (mặc định " + (lang === "en" ? "tiếng Anh" : "tiếng Việt") + "), " +
    "ngắn gọn, văn bản thuần, không dùng markdown. " +
    "Nếu đầu vào là âm thanh, ghi lại đúng lời nói vào transcript.";
  if (!control)
    return base + " Người dùng có thể hỏi bất cứ chủ đề nào. Ở khung này bạn không điều khiển được thiết bị; " +
      "nếu được yêu cầu, hãy hướng dẫn sang tab Tổng quan.";
  return base + " Ở khung này bạn điều khiển được thiết bị qua mảng commands: " +
    "máy bơm (pump ON/OFF/AUTO), cửa dùng servo (servo OPEN/CLOSE/TOGGLE), đèn LED (led RED/YELLOW/BLUE/AUTO, không có lệnh tắt). " +
    "Chỉ đưa lệnh khi câu MỚI NHẤT của người dùng yêu cầu rõ ràng; câu hỏi, câu phủ định, câu mơ hồ hoặc không nghe rõ thì commands để rỗng và hỏi lại. " +
    "Không lặp lại lệnh của các câu trước. Không hỗ trợ hẹn giờ. " +
    "Nói là 'gửi lệnh', không khẳng định thiết bị đã chạy. Dữ liệu hiện tại (null là chưa có): " + state;
}

async function askGemini(body, key, stream) {
  let last;
  const t0 = Date.now();
  for (const model of AI_MODELS) {
    let r;
    try {
    r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + (stream ? ":streamGenerateContent?alt=sse" : ":generateContent"), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      // bản Lite suy luận mức "minimal" cho nhanh, các bản khác dùng "low"
      body: JSON.stringify({ ...body, generationConfig: { ...body.generationConfig,
        thinkingConfig: { thinkingLevel: model.includes("lite") ? "minimal" : "low" } } }),
      signal: AbortSignal.timeout(30000)
    });
    } catch (e) {   // mất mạng hoặc quá 30 giây: thử model tiếp theo
      last = { message: e.cause?.code || e.message };
      console.error("Gemini", model, last.message);
      continue;
    }
    if (r.ok) {
      console.log("Gemini", model, "trả lời sau", Date.now() - t0, "ms");
      return stream ? r : r.json();
    }
    const d = await r.json().catch(() => ({}));
    last = { status: r.status, message: d.error?.message || "" };
    console.error("Gemini", model, last.status, last.message);
    if (![404, 429, 500, 503].includes(r.status)) break;   // lỗi khác (sai key...) thì đổi model cũng vô ích
  }
  throw last;
}

app.post("/api/ai", auth, aiLimiter, express.json({ limit: "3mb" }), async (req, res) => {
  const b = req.body || {};
  const control = b.mode === "control";
  const key = control ? AI_KEY : AI_CHAT_KEY;
  if (!key) return res.status(503).json({ error: "ai_nokey" });
  const contents = (Array.isArray(b.messages) ? b.messages : []).slice(-12)
    .map((m) => ({ role: m?.role === "model" ? "model" : "user", parts: [{ text: String(m?.text || "").slice(0, 2000) }] }))
    .filter((m) => m.parts[0].text);
  if (typeof b.audio === "string" && b.audio)
    contents.push({ role: "user", parts: [{ inlineData: { mimeType: "audio/wav", data: b.audio } }] });
  if (!contents.length || contents[contents.length - 1].role !== "user") return res.status(400).json({ error: "ai_fail" });

  /* Chat thường bằng chữ: trả về từng đoạn để người dùng thấy chữ ngay */
  if (!control && b.stream && !b.audio) return streamReply(res, key, {
    systemInstruction: { parts: [{ text: aiPrompt(false, b.lang) }] }, contents, generationConfig: {}
  });

  const properties = { transcript: { type: "STRING" }, reply: { type: "STRING" } };
  if (control) properties.commands = { type: "ARRAY", items: { type: "STRING", enum: AI_CMDS } };

  try {
    const d = await askGemini({
      systemInstruction: { parts: [{ text: aiPrompt(control, b.lang, JSON.stringify(b.state || {}).slice(0, 600)) }] },
      contents,
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: { type: "OBJECT", properties, required: Object.keys(properties) }
      }
    }, key);
    const text = textOf(d);
    const out = JSON.parse(text);
    res.json({
      transcript: String(out.transcript || ""),
      reply: String(out.reply || ""),
      commands: control && Array.isArray(out.commands) ? out.commands.filter((c) => AI_CMDS.includes(c)).slice(0, 5) : []
    });
  } catch (e) { aiError(res, e); }
});

function aiError(res, e) {
  const code = e.status === 429 ? "ai_quota" : [400, 401, 403].includes(e.status) ? "ai_key" : "ai_fail";
  if (!e.status) console.error("AI:", e.message);
  const detail = [e.status, e.message].filter(Boolean).join(" ").slice(0, 200);   // lý do lỗi, hiện trong khung chat
  res.status(502).json({ error: code, detail });
}

const textOf = (d) => (d.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");

async function streamReply(res, key, body) {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  try {
    const r = await askGemini(body, key, true);
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const text = textOf(JSON.parse(line.slice(5)));
        if (text) res.write(text);
      }
    }
    if (res.headersSent) return res.end();
    console.error("AI: luồng trả lời rỗng, thử lại kiểu thường");
  } catch (e) {
    console.error("AI stream:", e.status || "", e.message);
    if (res.headersSent) return res.destroy();
  }
  /* Dự phòng: gọi kiểu thường, trả cả câu một lần */
  try {
    const d = await askGemini(body, key);
    const text = textOf(d);
    if (!text) throw { message: "Gemini không trả về chữ: " + (d.candidates?.[0]?.finishReason || d.promptFeedback?.blockReason || "?") };
    res.send(text);
  } catch (e) {
    res.removeHeader("Content-Type");
    aiError(res, e);
  }
}

/* ===== NỘI DUNG TRANG WEB: ai cũng đọc được, người đã đăng nhập thì sửa được ===== */
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const cleanSched = (arr) => (Array.isArray(arr) ? arr : []).slice(0, 100).map((b) => ({
  id: Number(b.id) || Date.now(),
  name: String(b.name || "").slice(0, 40),
  loc: String(b.loc || "").slice(0, 40),
  time: /^\d{2}:\d{2}$/.test(b.time) ? b.time : "06:00",
  dur: Math.max(1, Math.min(180, Number(b.dur) || 30)),
  days: (Array.isArray(b.days) ? b.days : []).map(Number).filter((d) => d >= 0 && d <= 6),
  note: String(b.note || "").slice(0, 80),
  on: b.on !== false
})).filter((b) => b.name && b.days.length);

const cleanTexts = (t) => {
  const o = {};
  if (t && typeof t === "object")
    for (const k of Object.keys(t).slice(0, 50)) o[k.slice(0, 30)] = String(t[k]).slice(0, 1000);
  return o;
};

app.get("/api/site", (req, res) => {
  const s = loadSite();
  res.setHeader("Cache-Control", "no-store");
  res.json({ v: s.v || 0, schedules: s.schedules || [], texts: s.texts || {},
             cover: s.cover || "", map: s.map || "", video: s.video || "" });
});

app.put("/api/site", auth, (req, res) => {
  const s = loadSite();
  if (own(req.body, "schedules")) s.schedules = cleanSched(req.body.schedules);
  if (own(req.body, "texts")) s.texts = cleanTexts(req.body.texts);
  res.json({ v: saveSite(s) });
});

/* Upload ảnh/video: nhận file thô (không cần multer), ghi thẳng ra đĩa */
const IMG_TYPES = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };
const KINDS = {
  cover: { max: 8 * 1024 * 1024, types: IMG_TYPES },
  map:   { max: 8 * 1024 * 1024, types: IMG_TYPES },
  video: { max: 200 * 1024 * 1024, types: { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-m4v": "mp4" }}
};

app.put("/api/upload/:kind", auth, (req, res) => {
  const kind = req.params.kind;
  if (!own(KINDS, kind)) return res.status(404).json({ error: "kind" });
  const k = KINDS[kind];
  const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!own(k.types, type)) return res.status(415).json({ error: "type" });
  if (Number(req.headers["content-length"] || 0) > k.max) return res.status(413).json({ error: "big" });

  const fname = kind + "-" + Date.now() + "." + k.types[type];
  const tmp = path.join(UPLOAD_DIR, fname + ".part");
  const out = fs.createWriteStream(tmp);
  let size = 0, done = false;
  const fail = (status, code) => {
    if (done) return; done = true;
    req.unpipe(out); out.destroy(); fs.unlink(tmp, () => {});
    if (!res.headersSent) res.status(status).json({ error: code });
  };
  req.on("data", (c) => { size += c.length; if (size > k.max) fail(413, "big"); });
  req.on("aborted", () => fail(400, "abort"));
  req.on("error", () => fail(400, "abort"));
  out.on("error", () => fail(500, "write"));
  out.on("finish", () => {
    if (done) return;
    if (!size) return fail(400, "empty");
    done = true;
    fs.renameSync(tmp, path.join(UPLOAD_DIR, fname));
    const s = loadSite();
    if (s[kind]) fs.unlink(path.join(UPLOAD_DIR, path.basename(s[kind])), () => {});  // xóa file cũ
    s[kind] = "/uploads/" + fname;
    res.json({ url: s[kind], v: saveSite(s) });
  });
  req.pipe(out);
});

app.delete("/api/upload/:kind", auth, (req, res) => {
  const kind = req.params.kind;
  if (!own(KINDS, kind)) return res.status(404).json({ error: "kind" });
  const s = loadSite();
  if (s[kind]) fs.unlink(path.join(UPLOAD_DIR, path.basename(s[kind])), () => {});
  s[kind] = "";
  res.json({ v: saveSite(s) });
});

app.use("/uploads", express.static(UPLOAD_DIR, { maxAge: "7d", immutable: true }));  // hỗ trợ tua video
/* Phục vụ giao diện web */
app.use(express.static(path.join(__dirname, "public")));

app.listen(PORT, () => console.log("ESP32 Hub chạy tại http://localhost:" + PORT));
