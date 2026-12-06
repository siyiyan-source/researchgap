/* db.js —— PostgreSQL 连接与自动建表（本地 Postgres / Neon 云库通用）【server v0.2】
 * 连接串一律走环境变量 DATABASE_URL（绝不硬编码）；Neon 等云库需要 SSL，
 * 通过连接串含 "neon"/"sslmode" 或显式 PGSSL=require 自动判断。
 * v0.2 变更：新增幂等列迁移（ADD COLUMN IF NOT EXISTS）——
 * 修复 tasks.error 列缺失导致管线异常写入失败、任务永久卡 queued 的缺陷；
 * 同时对全部后补列（projects.deleted_at / papers.file_ref / api_keys.config）做旧库补齐，
 * 对 Neon 现库直接生效（CREATE TABLE IF NOT EXISTS 不会为已存在的表补列）。 */
const { Pool } = require("pg");

const DATABASE_URL = process.env.DATABASE_URL || "";
/* 云端托管库（Neon）强制 SSL；本地连接不启用，保证两端通用 */
const needSSL = /neon|sslmode/.test(DATABASE_URL) || process.env.PGSSL === "require";

/* 免费层小连接池：上限 5，避免超出 Neon 免费额度 */
const pool = new Pool({
  connectionString: DATABASE_URL || undefined,
  ssl: needSSL ? { rejectUnauthorized: false } : undefined,
  max: 5,
});

/* 统一查询入口：所有路由模块通过 q(sql, params) 访问数据库 */
const q = (text, params) => pool.query(text, params);

/* 启动时自动建表（全部 IF NOT EXISTS，幂等可重复执行）。
 * 表结构与任务书约定的七张表一致，两处最小必要补充（均在交付说明中留痕）：
 * 1) projects.deleted_at：软删除标记（PRD §7 级联删除规则：软删除 30 天后彻底删除）；
 * 2) api_keys.config：非密钥配置（接口地址/模型名/输出语言）随 Key 一并托管，
 *    避免明文配置散落其他表；密钥本体仍然只存 key_enc/iv/tag 三段密文。 */
async function initSchema() {
  await q(`CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    email         TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    /* v1.3 评审账号机制：凭注册码注册 → is_review=true、free_quota=REVIEW_QUOTA（默认 3）；
     * 任务启动成功扣 1 次，扣至 ≤0 置 locked=true（彻底锁定，普通账号恒为 false） */
    is_review     BOOLEAN NOT NULL DEFAULT false,
    free_quota    INTEGER,
    locked        BOOLEAN NOT NULL DEFAULT false
  )`);

  await q(`CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
  )`);

  await q(`CREATE TABLE IF NOT EXISTS projects (
    id         SERIAL PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
  )`);

  await q(`CREATE TABLE IF NOT EXISTS papers (
    id         SERIAL PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT '',
    lang       TEXT NOT NULL DEFAULT '中文',
    size       TEXT NOT NULL DEFAULT '—',
    status     TEXT NOT NULL DEFAULT '已接收',
    abstract   TEXT NOT NULL DEFAULT '',
    /* file_ref：PDF 解析出的纯文本（临时驻留，供服务端管线断点续跑）；
     * 任务进入终态（完成/失败/终止）时统一清空——数据库不保存 PDF 原文，只存解析文本的必要暂存 */
    file_ref   TEXT,
    /* v1.4：重试解析连续失败计数——第 2 次 422 失败判定为永久性（扫描件/无文字层），
     * 前端据此禁用该篇重试按钮，避免对真扫描件无限重试 */
    reparse_fails INTEGER NOT NULL DEFAULT 0,
    /* v1.5：OCR 兜底标记——该篇文本由 tesseract.js 从扫描件图像提取（准确率略低，前端/结果标注建议核对） */
    ocr        BOOLEAN NOT NULL DEFAULT false
  )`);

  await q(`CREATE TABLE IF NOT EXISTS tasks (
    id            SERIAL PRIMARY KEY,
    project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    /* queued/parsing/clustering/gaps/topics/done/failed/paused_ck/paused_breaker */
    status        TEXT NOT NULL DEFAULT 'queued',
    stage         TEXT NOT NULL DEFAULT 'queued',
    progress_json JSONB NOT NULL DEFAULT '{}',
    started_at    TIMESTAMPTZ,
    finished_at   TIMESTAMPTZ
  )`);

  await q(`CREATE TABLE IF NOT EXISTS results (
    task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    data    JSONB NOT NULL
  )`);

  await q(`CREATE TABLE IF NOT EXISTS api_keys (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    key_enc TEXT NOT NULL,
    iv      TEXT NOT NULL,
    tag     TEXT NOT NULL,
    config  JSONB NOT NULL DEFAULT '{}'
  )`);

  /* 进度轮询常用条件：按项目 + 状态查活跃任务 */
  await q(`CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id)`);

  /* v0.2 幂等列迁移（对 Neon 等已存在的旧库生效；CREATE TABLE IF NOT EXISTS 不补列）：
   * 覆盖全部「后补列」，保证任何历史版本的库都能升到当前结构 */
  await q(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`);
  await q(`ALTER TABLE papers ADD COLUMN IF NOT EXISTS file_ref TEXT`);
  await q(`ALTER TABLE papers ADD COLUMN IF NOT EXISTS reparse_fails INTEGER NOT NULL DEFAULT 0`);
  await q(`ALTER TABLE papers ADD COLUMN IF NOT EXISTS ocr BOOLEAN NOT NULL DEFAULT false`);
  await q(`ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS config JSONB DEFAULT '{}'`);
  await q(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS error TEXT`);
  /* v1.3 评审账号列（旧库幂等补齐） */
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_review BOOLEAN NOT NULL DEFAULT false`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS free_quota INTEGER`);
  await q(`ALTER TABLE users ADD COLUMN IF NOT EXISTS locked BOOLEAN NOT NULL DEFAULT false`);
}

module.exports = { pool, q, initSchema };
