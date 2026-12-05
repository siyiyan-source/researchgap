/* routes/auth.js —— 注册 / 登录 / 登出 / 会话校验
 * 密码 bcrypt 哈希存储（≥8 位）；登录成功签发 7 天有效的 session token（随机 32 字节十六进制）。
 * 后续增强（本期不实现，需自有域名 + SMTP 服务）：注册改为邮箱验证码制——
 * 发码（60 秒可重发、10 分钟有效期）→ 校验码后建号；届时仅需替换注册入口，登录逻辑不变。 */
const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { q } = require("../db");

const router = express.Router();
const SESSION_DAYS = 7; /* 会话有效期：7 天 */
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/* ---- 会话校验中间件：所有业务路由挂载在 requireAuth 之后 ---- */
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return res.status(401).json({ error: "未登录：请在请求头携带 Authorization: Bearer <token>" });
  try {
    const r = await q(
      `SELECT s.token, s.expires_at, u.id AS user_id, u.email
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token = $1`,
      [token]
    );
    const row = r.rows[0];
    if (!row) return res.status(401).json({ error: "会话无效：请重新登录" });
    if (new Date(row.expires_at) <= new Date()) {
      await q("DELETE FROM sessions WHERE token = $1", [token]); /* 过期即清理 */
      return res.status(401).json({ error: "会话已过期：请重新登录" });
    }
    req.user = { id: row.user_id, email: row.email, token };
    next();
  } catch (e) {
    next(e);
  }
}

/* 注册：email + password（≥8 位）。邮箱重复返回 409。 */
router.post("/register", async (req, res, next) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (!EMAIL_RE.test(email)) return res.status(400).json({ error: "请输入有效邮箱地址" });
    if (password.length < 8) return res.status(400).json({ error: "密码至少 8 位" });
    const dup = await q("SELECT 1 FROM users WHERE email = $1", [email]);
    if (dup.rows.length) return res.status(409).json({ error: "该邮箱已注册，请直接登录" });
    const hash = await bcrypt.hash(password, 10);
    const r = await q(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email, created_at",
      [email, hash]
    );
    /* 注册即登录：直接签发会话，减少一步操作 */
    const sess = await createSession(r.rows[0].id);
    res.status(201).json({ user: { id: r.rows[0].id, email }, ...sess });
  } catch (e) { next(e); }
});

/* 登录：校验邮箱密码，签发 7 天会话 */
router.post("/login", async (req, res, next) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const r = await q("SELECT id, email, password_hash FROM users WHERE email = $1", [email]);
    const user = r.rows[0];
    /* 用户不存在与密码错误返回同一文案，避免枚举注册邮箱 */
    if (!user || !(await bcrypt.compare(password, user.password_hash)))
      return res.status(401).json({ error: "邮箱或密码错误" });
    const sess = await createSession(user.id);
    res.json({ user: { id: user.id, email: user.email }, ...sess });
  } catch (e) { next(e); }
});

/* 登出：删除当前会话记录 */
router.post("/logout", requireAuth, async (req, res, next) => {
  try {
    await q("DELETE FROM sessions WHERE token = $1", [req.user.token]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* 会话自查：前端重开页面时用它恢复登录态 */
router.get("/me", requireAuth, (req, res) => {
  res.json({ user: { id: req.user.id, email: req.user.email } });
});

/* 签发会话：随机 token + 7 天过期时间 */
async function createSession(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  const expires = new Date(Date.now() + SESSION_DAYS * 86400 * 1000);
  await q("INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)", [token, userId, expires]);
  return { token, expires_at: expires.toISOString() };
}

module.exports = { router, requireAuth };
