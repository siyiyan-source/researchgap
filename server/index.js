/* index.js —— ResearchGap v2 服务端入口
 * 组装：helmet 安全头 → CORS（GitHub Pages + localhost，CORS_ORIGIN 可配多值）→ 基础限流（令牌桶）
 * → 业务路由（全部经 session 校验）→ 统一错误处理。
 * 启动：自动建表（幂等）→ 遗留任务清扫（服务重启时进行中任务标记失败，暂停任务可恢复）→ 监听 PORT。 */
require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const { pool, initSchema, q } = require("./db");

const app = express();
const PORT = Number(process.env.PORT || 3000);

/* ---- 安全头（helmet 默认集；纯 API 无需 CSP 放行页面资源，关闭以减小干扰）---- */
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: "cross-origin" } }));

/* ---- CORS：允许 GitHub Pages 域名与 localhost；CORS_ORIGIN 环境变量逗号分隔多值，支持 *.example 通配 ---- */
const DEFAULT_ORIGINS = ["http://localhost:*", "http://127.0.0.1:*", "https://*.github.io"];
const ALLOWED = String(process.env.CORS_ORIGIN || "")
  .split(",").map(s => s.trim()).filter(Boolean).concat(DEFAULT_ORIGINS);
function originAllowed(origin) {
  if (!origin) return true; /* 非浏览器客户端（curl/健康检查）放行 */
  return ALLOWED.some(pat => {
    if (pat.includes("*")) {
      const re = new RegExp("^" + pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*") + "$");
      return re.test(origin);
    }
    return pat === origin;
  });
}
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (originAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "false");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

/* ---- 基础限流：简单令牌桶（内存实现，单实例足够）----
 * 全局 120 请求/分钟/IP；认证接口单独收紧到 15 请求/分钟/IP */
function tokenBucket(cap, perMs) {
  const buckets = new Map();
  return (req, res, next) => {
    const key = req.ip || "unknown";
    const now = Date.now();
    let b = buckets.get(key);
    if (!b) { b = { tokens: cap, last: now }; buckets.set(key, b); }
    /* 按时间比例回填令牌 */
    b.tokens = Math.min(cap, b.tokens + ((now - b.last) / perMs) * cap);
    b.last = now;
    if (b.tokens < 1) return res.status(429).json({ error: "请求过于频繁，请稍后再试" });
    b.tokens -= 1;
    /* 防桶无限增长：超过 5000 个 IP 时清理最旧记录 */
    if (buckets.size > 5000) buckets.clear();
    next();
  };
}
const globalLimit = tokenBucket(120, 60 * 1000);
const authLimit = tokenBucket(15, 60 * 1000);
app.use(globalLimit);

/* ---- 请求体解析：JSON 体积上限 3MB（题录/摘要导入足够，PDF 走 multipart 不经此项）---- */
app.use(express.json({ limit: "3mb" }));

/* ---- 健康检查（Render 探针用；不鉴权）---- */
app.get("/api/health", async (req, res) => {
  /* 保活友好：轻量 DB 查询，配合外部 ping 让 Render/Neon 免费层不休眠 */
  try { await require("./db").q("SELECT 1"); }
  catch (e) { return res.status(503).json({ ok: false, db: false, error: "数据库连接失败" }); }
  res.json({ ok: true, db: true, mock: process.env.MOCK === "1" });
});

/* ---- 业务路由 ---- */
const { router: authRouter, requireAuth } = require("./routes/auth");
const { router: keysRouter } = require("./routes/keys");
const { router: llmRouter } = require("./routes/llm");
const { router: projectsRouter } = require("./routes/projects");
const { router: tasksRouter } = require("./routes/tasks");
const { router: lookupRouter } = require("./routes/lookup");

app.use("/api/auth", authLimit, authRouter);
app.use("/api/keys", keysRouter);           /* 内部已挂 requireAuth */
app.use("/api/llm", llmRouter);             /* 内部已挂 requireAuth */
app.use("/api/projects", projectsRouter);   /* 内部已挂 requireAuth */
app.use("/api/tasks", tasksRouter);         /* 内部已挂 requireAuth */
app.use("/api/lookup", lookupRouter);       /* 内部已挂 requireAuth */

/* 404 与统一错误处理：不回传堆栈；日志不打印请求体（防 Key/正文泄入日志，NF4）
 * v0.3：multer 上传类错误（文件大小/字段数/类型）归为 400 客户端错误——
 * multer 中间件的错误直达此处，路由层 catch 拿不到（冒烟 U3：.txt 上传曾按 500 返回） */
app.use((req, res) => res.status(404).json({ error: "接口不存在：" + req.method + " " + req.path }));
app.use((err, req, res, next) => { /* eslint-disable-line no-unused-vars */
  console.error("[error]", req.method, req.path, "-", err && err.message);
  let status = err && err.status;
  if (!status && err && (err.name === "MulterError" || err.code === "LIMIT_FILE_SIZE" || err.code === "LIMIT_UNEXPECTED_FILE"))
    status = 400;
  res.status(status || 500).json({ error: (err && err.message) || "服务内部错误" });
});

/* ---- 启动：建表 → 遗留任务清扫 → 监听 ---- */
async function start() {
  await initSchema();
  /* 服务重启清扫：异步协程已随进程丢失，进行中任务不可能继续——标记失败（可重新发起）；
   * paused_ck / paused_breaker 保留，可通过 confirm / breaker-continue 接口重启管线（自动跳过已完成阶段）
   * v0.2：中断原因改写 error 列（该列由 db.js 迁移保证存在），GET /status 据此向前端展示 */
  const sweep = await q(
    `UPDATE tasks SET status = 'failed', finished_at = now(),
        error = '服务重启导致任务中断（可重新发起分析）'
      WHERE status IN ('queued','parsing','clustering','gaps','topics') RETURNING id`);
  if (sweep.rows.length) console.log("[startup] 清扫遗留进行中任务：", sweep.rows.map(r => r.id).join(","));
  app.listen(PORT, () => {
    console.log("ResearchGap server listening on :" + PORT + (process.env.MOCK === "1" ? "（mock 模式）" : ""));
    if (!process.env.DATABASE_URL) console.warn("[startup] 警告：未配置 DATABASE_URL，数据库操作将失败");
    if (!process.env.MASTER_KEY) console.warn("[startup] 警告：未配置 MASTER_KEY，API Key 加密托管不可用");
  });
}

start().catch(e => { console.error("[startup] 启动失败：", e.message); process.exit(1); });
