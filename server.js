const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, "users.json");
const SECRET_FILE = path.join(__dirname, ".secret");

/* Khóa bí mật ký token: tự tạo 1 lần rồi lưu lại */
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

function auth(req, res, next) {
  const h = req.headers.authorization || "";
  try {
    req.auth = jwt.verify(h.replace(/^Bearer /, ""), SECRET);
    next();
  } catch { res.status(401).json({ error: "auth" }); }
}

const app = express();
app.use(express.json({ limit: "10kb" }));

/* CORS: để mở file index.html trực tiếp vẫn gọi được API */
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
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

/* Phục vụ giao diện web */
app.use(express.static(path.join(__dirname, "public")));

app.listen(PORT, () => console.log("ESP32 Hub chạy tại http://localhost:" + PORT));