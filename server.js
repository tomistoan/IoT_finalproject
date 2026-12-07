const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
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
app.use(express.json({ limit: "200kb" }));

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
