/* routes/lookup.js —— DOI 双源元数据查询：Semantic Scholar 主源 → OpenAlex 兜底
 * 取 标题/作者/年份/摘要；两源都失败返回明确错误（提示手动粘贴摘要兜底，PRD §6.2 / RK5）。 */
const express = require("express");
const { requireAuth } = require("./auth");

const router = express.Router();
router.use(requireAuth);

/* 带超时的 GET JSON */
async function getJSON(url, timeoutMs) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), timeoutMs || 8000);
  try {
    const resp = await fetch(url, { headers: { "User-Agent": "ResearchGap/0.1 (mailto:researchgap-app@example.com)" }, signal: ctrl.signal });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    return await resp.json();
  } finally { clearTimeout(to); }
}

/* 从输入行提取 DOI（与前端同一正则） */
function extractDOI(s) {
  const m = String(s || "").match(/10\.\d{4,9}\/\S+/);
  return m ? m[0].replace(/[.,;)\]]+$/, "") : null;
}

/* Semantic Scholar：字段 title/authors/year/abstract */
async function fromSemanticScholar(doi) {
  const data = await getJSON(
    "https://api.semanticscholar.org/graph/v1/paper/DOI:" + encodeURIComponent(doi) +
    "?fields=title,authors,year,abstract", 8000);
  if (!data || (!data.title && !data.abstract)) throw new Error("源返回为空");
  return {
    source: "semantic_scholar",
    title: String(data.title || ""),
    authors: (data.authors || []).map(a => a.name).filter(Boolean),
    year: data.year ? String(data.year) : "",
    abstract: String(data.abstract || ""),
  };
}

/* OpenAlex：abstract 为倒排索引，需重组为原文 */
async function fromOpenAlex(doi) {
  const data = await getJSON("https://api.openalex.org/works/doi:" + encodeURIComponent(doi), 8000);
  if (!data || (!data.title && !data.display_name)) throw new Error("源返回为空");
  let abstract = "";
  const inv = data.abstract_inverted_index;
  if (inv && typeof inv === "object") {
    const slots = [];
    for (const [word, positions] of Object.entries(inv)) {
      for (const pos of positions) slots[pos] = word;
    }
    abstract = slots.filter(Boolean).join(" ");
  } else if (typeof data.abstract === "string") abstract = data.abstract;
  return {
    source: "openalex",
    title: String(data.title || data.display_name || ""),
    authors: (data.authorships || []).map(a => a.display_name).filter(Boolean),
    year: data.publication_year ? String(data.publication_year) : "",
    abstract: abstract.slice(0, 5000),
  };
}

/* GET /api/lookup?doi=... */
router.get("/", async (req, res, next) => {
  try {
    const doi = extractDOI(req.query.doi);
    if (!doi) return res.status(400).json({ error: "无法从输入中识别 DOI（形如 10.xxxx/xxxx）" });
    const errs = [];
    /* 主源 Semantic Scholar */
    try { return res.json(await fromSemanticScholar(doi)); }
    catch (e) { errs.push("Semantic Scholar：" + e.message); }
    /* 兜底 OpenAlex */
    try { return res.json(await fromOpenAlex(doi)); }
    catch (e) { errs.push("OpenAlex：" + e.message); }
    /* 双源均失败：明确报错，引导手动粘贴摘要兜底 */
    res.status(502).json({ error: "DOI 双源查询均失败（" + errs.join("；") + "）。该 DOI 可能不存在或外部 API 限流，请手动粘贴标题与摘要兜底。" });
  } catch (e) { next(e); }
});

module.exports = { router };
