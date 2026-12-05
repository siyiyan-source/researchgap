/* routes/keys.js —— BYOK API Key 托管（AES-256-GCM 加密存库，任何接口不回传明文）
 * 主密钥走环境变量 MASTER_KEY（绝不硬编码）；用户上传的 Key 加密为 key_enc/iv/tag 三段密文。
 * 同时托管非密钥配置（接口地址/模型名/输出语言）于 api_keys.config（JSONB）。 */
const express = require("express");
const crypto = require("crypto");
const { q } = require("../db");
const { normalizeBase, validateKeyFormat, callLLM, isMock } = require("./llm");
const { requireAuth } = require("./auth");

const router = express.Router();
router.use(requireAuth);

/* ---- AES-256-GCM 加解密 ----
 * 主密钥：对 MASTER_KEY 做一次 SHA-256 得到 32 字节密钥（用户只需填任意长的高熵随机串） */
function masterKey() {
  if (!process.env.MASTER_KEY) throw new Error("服务端未配置 MASTER_KEY 环境变量，无法加密保存 Key");
  return crypto.createHash("sha256").update(process.env.MASTER_KEY, "utf8").digest();
}
function encryptPlain(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return { key_enc: enc.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
}
/* 解密；失败返回空串（与前端 decryptKey 的容错行为一致） */
function decryptStored(row) {
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey(), Buffer.from(row.iv, "base64"));
    decipher.setAuthTag(Buffer.from(row.tag, "base64"));
    const pt = Buffer.concat([decipher.update(Buffer.from(row.key_enc, "base64")), decipher.final()]);
    return pt.toString("utf8");
  } catch (e) { return ""; }
}

/* 读取当前用户的 Key 行（含配置） */
async function loadKeyRow(userId) {
  const r = await q("SELECT user_id, key_enc, iv, tag, config FROM api_keys WHERE user_id = $1", [userId]);
  return r.rows[0] || null;
}

/* 保存/更换 Key：PUT /api/keys  {key, base?, model?, lang?}
 * Key 格式校验（含 mock 模式——绝不绕过）；成功只返回掩码，不回传明文 */
router.put("/", async (req, res, next) => {
  try {
    const key = String(req.body.key || "").trim();
    const fmtErr = validateKeyFormat(key);
    if (fmtErr) return res.status(400).json({ error: fmtErr });
    const cfg = {
      base: normalizeBase(req.body.base || "https://api.deepseek.com/v1"),
      model: String(req.body.model || "deepseek-chat").trim(),
      lang: req.body.lang === "英文" ? "英文" : "中文",
    };
    const enc = encryptPlain(key);
    /* UPSERT：每用户仅一条 Key 记录（更换即覆盖） */
    await q(
      `INSERT INTO api_keys (user_id, key_enc, iv, tag, config) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET key_enc = $2, iv = $3, tag = $4, config = $5`,
      [req.user.id, enc.key_enc, enc.iv, enc.tag, JSON.stringify(cfg)]
    );
    res.json({ ok: true, masked: maskKey(key), config: cfg });
  } catch (e) { next(e); }
});

/* 查看配置：GET /api/keys —— 只返回掩码与配置，绝不回传明文 */
router.get("/", async (req, res, next) => {
  try {
    const row = await loadKeyRow(req.user.id);
    if (!row) return res.json({ has_key: false, masked: null, config: null });
    const plain = decryptStored(row);
    res.json({
      has_key: true,
      masked: plain ? maskKey(plain) : null, /* 解密失败（如 MASTER_KEY 更换）时掩码为空并提示重存 */
      key_broken: !plain,
      config: row.config || {},
    });
  } catch (e) { next(e); }
});

/* 删除 Key：DELETE /api/keys */
router.delete("/", async (req, res, next) => {
  try {
    await q("DELETE FROM api_keys WHERE user_id = $1", [req.user.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* 测试连接：POST /api/keys/test  {base?, model?}
 * 服务端直调 {base}/chat/completions 发 1 token 探测请求（10 秒上限），
 * 错误分类与前端一致：鉴权失败/地址错误/限流/网络错误/超时/解析失败；成功可选拉取模型列表 */
router.post("/test", async (req, res, next) => {
  try {
    const row = await loadKeyRow(req.user.id);
    if (!row) return res.status(400).json({ ok: false, kind: "config", error: "尚未保存 API Key：请先填写并保存" });
    const plain = decryptStored(row);
    const fmtErr = validateKeyFormat(plain);
    if (fmtErr) return res.status(400).json({ ok: false, kind: "config", error: fmtErr + "（请删除后重新填写并保存）" });
    const base = normalizeBase(req.body.base || (row.config && row.config.base) || "https://api.deepseek.com/v1");
    const model = String(req.body.model || (row.config && row.config.model) || "deepseek-chat").trim();
    /* mock 模式：不发真实请求，按剧本返回成功 + 模型列表（Key 校验已在上一步完成） */
    if (isMock()) {
      const r = await callLLM({ label: "probe", key: plain, model, base, task: { usage: { calls: 0, prompt: 0, completion: 0, total: 0 }, breakerLimit: Infinity }, noBreaker: true });
      return res.json({ ok: true, mock: true, base, model, models: r.models || [] });
    }
    try {
      await callLLM({
        label: "probe", base, key: plain, model,
        messages: [{ role: "user", content: "hi" }], maxTokens: 1, temperature: 0, timeout: 10000,
        task: { usage: { calls: 0, prompt: 0, completion: 0, total: 0 }, breakerLimit: Infinity }, noBreaker: true,
      });
    } catch (e) {
      return res.json({ ok: false, kind: e.kind, error: e.message });
    }
    /* 可选拉取模型列表（失败不影响测试结论） */
    let models = [];
    try {
      const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 5000);
      const mr = await fetch(base + "/models", { headers: { "Authorization": "Bearer " + plain }, signal: ctrl.signal });
      clearTimeout(to);
      if (mr.ok) { const mj = await mr.json(); models = ((mj && mj.data) || []).map(m => m.id).filter(Boolean).slice(0, 12); }
    } catch (e) { /* 模型列表拉取失败不影响结论 */ }
    res.json({ ok: true, base, model, models });
  } catch (e) { next(e); }
});

/* 掩码：保留前 5 位与后 4 位，其余以 * 代替；过短 Key 全掩码 */
function maskKey(k) {
  if (!k) return null;
  if (k.length <= 12) return "*".repeat(k.length);
  return k.slice(0, 5) + "*".repeat(k.length - 9) + k.slice(-4);
}

module.exports = { router, decryptStored, loadKeyRow, maskKey };
