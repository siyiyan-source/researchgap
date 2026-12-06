/* routes/projects.js —— 项目与文献 CRUD（全链路归属校验：只能操作自己的）
 * 文献三种入口（PRD P0-3）：
 *  ① PDF 上传：multer 内存存储，服务端 pdfjs-dist 旧版构建解析全文档（无页数上限），
 *     解析出的纯文本暂存 papers.file_ref（供服务端管线断点续跑），上传缓冲解析后立即丢弃——不落盘；
 *     解析失败/加密/扫描件 → 该篇降级为题录模式，不阻塞整批。
 *  ② DOI / BibTeX 题录导入：字段级本地解析（迁移自前端 importBib/parseBibtexEntry），单次 ≤100 条；
 *     DOI 元数据可经 GET /api/lookup 双源查询补全后由前端逐条创建。
 *  ③ 粘贴标题+摘要：单条摘要 ≤5000 字符。 */
const express = require("express");
const multer = require("multer");
const { q } = require("../db");
const { requireAuth } = require("./auth");
const { ocrPdfPages } = require("../ocr"); /* v1.5：扫描件 OCR 兜底 */

const router = express.Router();
router.use(requireAuth);

/* 上传校验限制（PRD §6.6）：单篇 PDF ≤50MB；单批题录 ≤100 条；单条摘要 ≤5000 字符；单项目 ≤50 篇 */
const PDF_MAX_BYTES = 50 * 1048576;
const PAPER_MAX = 50;
const BIB_MAX = 100;
const ABS_MAX = 5000;

/* multer 内存存储：文件只进内存 Buffer，解析后立即丢弃，绝不写磁盘 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PDF_MAX_BYTES },
  fileFilter: (req, file, cb) => {
    if (!/\.pdf$/i.test(file.originalname || "")) {
      /* v0.3：校验类错误必须带 status=400——否则直达全局错误中间件按 500 返回（冒烟 U3 缺陷） */
      const err = new Error("仅支持 .pdf 格式");
      err.status = 400;
      return cb(err);
    }
    cb(null, true);
  },
});

/* ---- 归属校验工具 ----
 * 校验项目属于当前用户且未软删除；否则 404（不区分「不存在/无权限」，避免探测） */
async function assertProject(req, res) {
  const r = await q("SELECT id, user_id, name, created_at FROM projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL",
    [req.params.id || req.params.projectId, req.user.id]);
  if (!r.rows.length) { res.status(404).json({ error: "项目不存在" }); return null; }
  return r.rows[0];
}
/* 校验文献属于当前用户（经 project 归属联查） */
async function assertPaper(req, res) {
  const r = await q(
    `SELECT p.* FROM papers p JOIN projects pr ON pr.id = p.project_id
      WHERE p.id = $1 AND pr.user_id = $2 AND pr.deleted_at IS NULL`,
    [req.params.paperId || req.params.id, req.user.id]);
  if (!r.rows.length) { res.status(404).json({ error: "文献不存在" }); return null; }
  return r.rows[0];
}

/* 语种推断（迁移自前端 guessLang）：含 CJK 即判中文 */
function guessLang(t) { return /[一-龥]/.test(t) ? "中文" : "英文"; }

/* v1.2：multipart 文件名重解码（latin1 → utf8）
 * 采用条件（缺一不可）：重解码结果非空、含 CJK 字符、且不含 U+FFFD 替换符——
 * 否则保留原值（ASCII 名重解码往返不变；本身已是正确 UTF-8 的名字重解码只会更乱，故不采用）。
 * 正向自证样例：「A1_郑世林等_生成式人工智能如何影响中国劳动力薪资.pdf」经 utf8→latin1 误读后，
 * 再经本函数 latin1→utf8 重解码应完整还原（主会话以 curl 上传中文名 PDF 复测） */
function fixFilename(name) {
  try {
    const fixed = Buffer.from(String(name), "latin1").toString("utf8");
    if (fixed && /[一-龥]/.test(fixed) && !fixed.includes("�")) return fixed;
  } catch (e) { /* 解码异常保留原值 */ }
  return name;
}

/* ================ 项目 CRUD ================ */

/* 新建项目 */
router.post("/", async (req, res, next) => {
  try {
    const name = String(req.body.name || "").trim();
    if (!name) return res.status(400).json({ error: "请输入项目名称" });
    const dup = await q("SELECT 1 FROM projects WHERE user_id = $1 AND name = $2 AND deleted_at IS NULL", [req.user.id, name]);
    if (dup.rows.length) return res.status(409).json({ error: "已存在同名项目" });
    const r = await q("INSERT INTO projects (user_id, name) VALUES ($1, $2) RETURNING id, name, created_at", [req.user.id, name]);
    res.status(201).json(r.rows[0]);
  } catch (e) { next(e); }
});

/* 项目列表（不含软删除），附每项文献数与活跃任务状态 */
router.get("/", async (req, res, next) => {
  try {
    const r = await q(
      `SELECT pr.id, pr.name, pr.created_at,
              (SELECT count(*)::int FROM papers p WHERE p.project_id = pr.id) AS paper_count,
              (SELECT t.status FROM tasks t WHERE t.project_id = pr.id ORDER BY t.id DESC LIMIT 1) AS last_task_status,
              (SELECT t.id FROM tasks t WHERE t.project_id = pr.id ORDER BY t.id DESC LIMIT 1) AS last_task_id
         FROM projects pr
        WHERE pr.user_id = $1 AND pr.deleted_at IS NULL
        ORDER BY pr.id DESC`,
      [req.user.id]);
    res.json(r.rows);
  } catch (e) { next(e); }
});

/* 项目详情：项目 + 文献清单 + 最近一个任务（含进度摘要） */
router.get("/:id", async (req, res, next) => {
  try {
    const proj = await assertProject(req, res); if (!proj) return;
    const papers = await q(
      `SELECT id, title, source_type, lang, size, status, abstract, reparse_fails, ocr, (status = '已降级') AS degraded, (file_ref IS NOT NULL) AS has_text
         FROM papers WHERE project_id = $1 ORDER BY id`, [proj.id]);
    const tasks = await q(
      `SELECT id, status, stage, started_at, finished_at FROM tasks WHERE project_id = $1 ORDER BY id DESC LIMIT 1`, [proj.id]);
    res.json({ ...proj, papers: papers.rows, task: tasks.rows[0] || null });
  } catch (e) { next(e); }
});

/* 删除项目：软删除（PRD §7：列表不可见，30 天后彻底删除——彻底删除由后续定时任务实现） */
router.delete("/:id", async (req, res, next) => {
  try {
    const proj = await assertProject(req, res); if (!proj) return;
    await q("UPDATE projects SET deleted_at = now() WHERE id = $1", [proj.id]);
    res.json({ ok: true, note: "已软删除；30 天后彻底删除，期间可联系管理员恢复" });
  } catch (e) { next(e); }
});

/* ================ 文献：三种入口 ================ */

/* ② DOI / BibTeX 题录 + ③ 粘贴摘要 批量导入
 * body: {type: "doi"|"bibtex"|"abstract", content: string}
 * 行为迁移自前端 importBib/importAbs：超限拦截、无效行跳过、重复跳过，逐条返回明细 */
router.post("/:id/papers/import", async (req, res, next) => {
  try {
    const proj = await assertProject(req, res); if (!proj) return;
    const type = String(req.body.type || "");
    const raw = String(req.body.content || "");
    if (!raw.trim()) return res.status(400).json({ error: "请粘贴 DOI / BibTeX / 标题摘要内容" });
    const existing = await q("SELECT title FROM papers WHERE project_id = $1", [proj.id]);
    const titles = new Set(existing.rows.map(x => x.title));

    /* 单项目 50 篇上限 */
    const room = PAPER_MAX - titles.size;
    const added = [], invalid = [], dup = [], skipped = [];
    async function addPaper(title, sourceType, size, abstract) {
      title = String(title || "").trim();
      if (!title) { invalid.push(title); return; }
      if (titles.has(title)) { dup.push(title); return; }
      if (added.length >= room) { skipped.push(title); return; }
      const abs = String(abstract || "");
      const r = await q(
        `INSERT INTO papers (project_id, title, source_type, lang, size, status, abstract)
         VALUES ($1, $2, $3, $4, $5, '已接收', $6) RETURNING id, title, source_type, lang, size, status`,
        [proj.id, title, sourceType, guessLang(title), size || "—", abs.slice(0, ABS_MAX)]);
      titles.add(title);
      added.push(r.rows[0]);
    }

    if (type === "abstract") {
      /* ③ 粘贴摘要：按空行分块，首行为标题，其余为摘要；单条摘要 >5000 字符拦截 */
      const blocks = raw.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
      if (!blocks.length) return res.status(400).json({ error: "请按格式粘贴标题与摘要" });
      for (const b of blocks) {
        const ls = b.split("\n");
        const title = ls[0].trim();
        let abs = ls.slice(1).join(" ").trim();
        abs = abs.replace(/^摘要[:：]\s*/, "");
        if (abs.length > ABS_MAX) { skipped.push(title); continue; }
        await addPaper(title.length > 80 ? title.slice(0, 80) + "…" : title, "粘贴摘要", "—", abs);
      }
    } else {
      /* ② 题录：DOI 行 + BibTeX 条目混排；单次 ≤100 条 */
      const lines = raw.split("\n").map(s => s.trim()).filter(Boolean);
      const entries = raw.split(/(?=@\w+)/).map(s => s.trim()).filter(s => /^@\w+/.test(s));
      const doiLines = lines.filter(l => !l.startsWith("@"));
      if (doiLines.length + entries.length > BIB_MAX)
        return res.status(400).json({ error: "单次粘贴题录不能超过 " + BIB_MAX + " 条，请分批导入" });
      for (const l of doiLines) {
        const doi = (l.match(/10\.\d{4,9}\/\S+/) || [])[0];
        if (!doi) { invalid.push(l); continue; }
        /* 与前端一致：DOI 行先记占位题录；前端可用 GET /api/lookup 补全元数据后单条重建 */
        await addPaper("DOI 题录：" + doi, "题录导入", "—", "");
      }
      for (const entry of entries) {
        const f = parseBibtexEntry(entry);
        const title = (f.title || "").replace(/[{}]/g, "").trim();
        if (!title) { invalid.push(entry.slice(0, 40)); continue; }
        const yearM = (f.year || "").match(/\d{4}/);
        const abs = ((f.abstract || f.summary || "").trim()).slice(0, ABS_MAX);
        await addPaper(title, abs ? "题录导入（含摘要）" : "题录导入", yearM ? yearM[0] : "—", abs);
      }
    }
    res.json({
      added, added_count: added.length, invalid_count: invalid.length,
      dup_count: dup.length, skipped_count: skipped.length,
      note: skipped.length ? ("部分条目未加入：超出单批 " + PAPER_MAX + " 篇上限或单条摘要超 " + ABS_MAX + " 字符") : null,
    });
  } catch (e) { next(e); }
});

/* ① PDF 上传（单篇）：multipart 字段名 file。
 * 内存 Buffer → 校验魔数（%PDF-）→ pdfjs 全文档解析：
 * 成功 → 提取文本暂存 file_ref；失败（扫描件/超时/损坏）→ 原文以 pdfraw: 前缀暂存 file_ref，
 * 供用户「重试解析」（v1.1）；任务进入终态时统一按隐私策略清理（tasks.js saveTask 终态分支）。 */
router.post("/:id/papers/pdf", upload.single("file"), async (req, res, next) => {
  try {
    const proj = await assertProject(req, res); if (!proj) return;
    if (!req.file) return res.status(400).json({ error: "请上传 PDF 文件（multipart 字段名 file）" });
    const buf = req.file.buffer;
    /* v1.2：multer/busboy 默认按 latin1 解码 multipart filename——浏览器发送的 UTF-8 中文名
     * （如 A1_郑世林等_….pdf）被按 latin1 解读成乱码，且 guessLang 会据乱码把中文文献误判为英文。
     * 修复：latin1→utf8 重解码；当且仅当结果含 CJK 且无 U+FFFD 替换符时采用
     *（英文/ASCII 名重解码往返不变，自动走原值分支，不受影响）。
     * 注意：修复仅对新增上传生效，已入库的乱码标题需删除该篇后重新上传。 */
    const original = fixFilename(req.file.originalname || "（未命名）").replace(/\.pdf$/i, "");
    const sizeMB = (req.file.size / 1048576).toFixed(1) + " MB";
    const count = await q("SELECT count(*)::int AS n FROM papers WHERE project_id = $1", [proj.id]);
    if (count.rows[0].n >= PAPER_MAX)
      return res.status(400).json({ error: "已达单批 50 篇上限" });
    /* PDF 魔数校验（PRD §6.6：校验文件魔数） */
    if (buf.length < 5 || buf.toString("latin1", 0, 5) !== "%PDF-")
      return res.status(400).json({ error: "文件不是有效 PDF（魔数校验未通过）" });

    let text = null, ocr = false, status = "已解析", note = "解析完成";
    try {
      /* v1.5：统一提取入口——文字层解析 → 不足 50 字符（扫描件）时 OCR 兜底前两页 */
      const ex = await extractPdfText(buf);
      text = ex.text; ocr = ex.source === "ocr";
      note = ocr ? "文字层不足，已 OCR 提取（准确率略低，建议核对）" : "解析完成";
    } catch (e) {
      /* v1.1：解析失败的原文以 pdfraw: 前缀暂存 file_ref——支持用户在清单中「重试解析」；
       * 任务进入终态时随其他 file_ref 一并按隐私策略清理（tasks.js saveTask 终态分支） */
      status = "已降级";
      note = e.message === "PDF 已加密" ? "PDF 已加密，已降级为题录模式（重试解析亦无法解开加密）"
        : e.message === "OCR 超时" ? "OCR 超时（服务器算力不足），已降级为题录模式——可在清单中「重试解析」，服务器空闲时更可能成功"
        : /OCR/.test(e.message) ? "已尝试 OCR 仍无法提取文字（疑似扫描件/无文字层），已降级为题录模式"
        : e.message === "解析超时" ? "解析超时，已降级为题录模式（可在清单中重试解析）"
        : "解析失败：疑似扫描件/格式损坏，已降级为题录模式（可在清单中重试解析）";
      text = "pdfraw:" + buf.toString("base64");
    }
    /* 重复标题跳过（与前端行为一致） */
    const dup = await q("SELECT 1 FROM papers WHERE project_id = $1 AND title = $2", [proj.id, original]);
    if (dup.rows.length) return res.status(409).json({ error: "「" + original.slice(0, 24) + "…」已在清单中，已跳过重复项" });

    const r = await q(
      `INSERT INTO papers (project_id, title, source_type, lang, size, status, abstract, file_ref, ocr)
       VALUES ($1, $2, 'PDF 全文', $3, $4, $5, $6, $7, $8)
       RETURNING id, title, source_type, lang, size, status`,
      /* OCR 提取的篇：abstract 同步填入提取文本（截断），题录卡视图对老师可见 */
      [proj.id, original, guessLang(original), sizeMB, status, ocr ? text.slice(0, ABS_MAX) : "", text, ocr]);
    /* v1.10：has_text 随响应返回——前端增量插入清单行时详情区立即可用（不必等批次结束的全量刷新）；
     * v1.5：ocr 标记随响应返回（前端标注「OCR 提取，准确率略低」） */
    res.status(201).json({ ...r.rows[0], degraded: status === "已降级", has_text: true, ocr, note });
    /* buf 在此出作用域，由 GC 回收——解析内容只保留纯文本于库中，原文缓冲从不落盘 */
  } catch (e) {
    if (e && e.code === "LIMIT_FILE_SIZE") return res.status(400).json({ error: "文件超过 50MB 上限" });
    next(e);
  }
});

/* 单篇文献补建（前端经 /api/lookup 补全 DOI 元数据后用此入口入清单）
 * body: {title, source_type?, abstract?, size?} */
router.post("/:id/papers", async (req, res, next) => {
  try {
    const proj = await assertProject(req, res); if (!proj) return;
    const title = String(req.body.title || "").trim();
    if (!title) return res.status(400).json({ error: "缺少文献标题" });
    const count = await q("SELECT count(*)::int AS n FROM papers WHERE project_id = $1", [proj.id]);
    if (count.rows[0].n >= PAPER_MAX) return res.status(400).json({ error: "已达单批 50 篇上限" });
    const dup = await q("SELECT 1 FROM papers WHERE project_id = $1 AND title = $2", [proj.id, title]);
    if (dup.rows.length) return res.status(409).json({ error: "该文献已在清单中，已跳过重复项" });
    const abs = String(req.body.abstract || "");
    if (abs.length > ABS_MAX) return res.status(400).json({ error: "摘要超过 " + ABS_MAX + " 字符上限" });
    const r = await q(
      `INSERT INTO papers (project_id, title, source_type, lang, size, status, abstract)
       VALUES ($1, $2, $3, $4, $5, '已接收', $6)
       RETURNING id, title, source_type, lang, size, status`,
      [proj.id, title, String(req.body.source_type || "题录导入"), guessLang(title), String(req.body.size || "—"), abs]);
    res.status(201).json(r.rows[0]);
  } catch (e) { next(e); }
});

/* 文献清单 */
router.get("/:id/papers", async (req, res, next) => {
  try {
    const proj = await assertProject(req, res); if (!proj) return;
    const r = await q(
      `SELECT id, title, source_type, lang, size, status, abstract, reparse_fails, ocr, (status = '已降级') AS degraded, (file_ref IS NOT NULL) AS has_text
         FROM papers WHERE project_id = $1 ORDER BY id`, [proj.id]);
    res.json(r.rows);
  } catch (e) { next(e); }
});

/* 删除单篇文献 */
router.delete("/:id/papers/:paperId", async (req, res, next) => {
  try {
    const proj = await assertProject(req, res); if (!proj) return;
    const paper = await assertPaper(req, res); if (!paper) return;
    await q("DELETE FROM papers WHERE id = $1", [paper.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* v1.1 标记：file_ref 是否为「解析失败留存的原文件」（pdfraw: + base64）。
 * 解析成功的篇 file_ref 存提取文本；两类共用一列，靠前缀区分（提取文本不可能以该前缀开头） */
function isRawPdfRef(f) { return typeof f === "string" && f.indexOf("pdfraw:") === 0; }

/* v1.1：降级篇「重试解析」POST /api/projects/:id/papers/:paperId/reparse
 * 三路径：①留存原文 → pdfjs 全文档重解析（45s 超时）→ 成功更新 file_ref=提取文本/abstract（截断入库）/status='已解析'；
 * ②原文件缺失（任务终态已按隐私策略清理）→ 410 明确指引重新上传；
 * ③重解析仍失败（真扫描件/损坏）→ 422 明确建议手动粘贴摘要；status 保持 '已降级'，原文留存可再次重试。
 * 已完成的分析任务不追溯——重解析成功的篇自然参与下一次分析（前端帮助提示说明）。 */
router.post("/:id/papers/:paperId/reparse", async (req, res, next) => {
  try {
    const proj = await assertProject(req, res); if (!proj) return;
    const paper = await assertPaper(req, res); if (!paper) return;
    if (paper.source_type !== "PDF 全文")
      return res.status(400).json({ error: "仅 PDF 全文类文献支持重试解析" });
    if (paper.status === "已解析")
      return res.status(409).json({ error: "该文献已解析成功，无需重试" });
    if (!paper.file_ref)
      return res.status(410).json({ error: "原文件已按隐私策略清理，请删除该篇后重新上传" });
    if (!isRawPdfRef(paper.file_ref))
      return res.status(409).json({ error: "该文献已持有解析文本，无需重试" });
    let buf;
    try { buf = Buffer.from(paper.file_ref.slice("pdfraw:".length), "base64"); }
    catch (e) { return res.status(410).json({ error: "原文件数据异常，请删除该篇后重新上传" }); }
    /* 与既有解析共用魔数校验/超时/降级路径 */
    if (buf.length < 5 || buf.toString("latin1", 0, 5) !== "%PDF-")
      return res.status(422).json({ error: "解析失败：疑似扫描件或损坏，建议手动粘贴摘要" });
    let ex = null;
    try { ex = await extractPdfText(buf); }
    catch (e) {
      /* v1.4：同一篇第二次重解析仍失败 → 判定永久性（扫描件/无文字层，CNKI 下载常见），
       * 消息改永久口径并随 permanent:true 返回——前端据此禁用该篇重试按钮，避免无限重试；
       * 首次失败按瞬态口径提示可重试（超时/服务波动场景实际可恢复）。
       * v1.5：加密 PDF 直接判永久（OCR 与重试都无法解开加密），不计入重试次数 */
      if (e.message === "PDF 已加密")
        return res.status(422).json({ error: "该文献为加密 PDF，无法提取文本（重试无效），建议手动粘贴摘要", permanent: true });
      const f = await q("UPDATE papers SET reparse_fails = reparse_fails + 1 WHERE id = $1 RETURNING reparse_fails", [paper.id]);
      const permanent = f.rows[0].reparse_fails >= 2;
      return res.status(422).json({
        error: permanent ? "该文献为扫描件（无文字层），重试无法提取文本，建议手动粘贴摘要" : "解析服务暂时失败，可重试",
        permanent,
      });
    }
    const upd = await q(
      `UPDATE papers SET file_ref = $1, abstract = $2, status = '已解析', ocr = $3, reparse_fails = 0
        WHERE id = $4 RETURNING id, title, status`,
      [ex.text, ex.text.slice(0, ABS_MAX), ex.source === "ocr", paper.id]);
    res.json({ ...upd.rows[0], ocr: ex.source === "ocr", note: "重新解析成功：已完成的分析不追溯，该篇将参与下一次分析" });
  } catch (e) { next(e); }
});

/* ---- PDF 全文档文字层解析（pdfjs-dist 旧版构建，Node 端主线程运行）----
 * 无页数上限，逐页提取文本；提取有效字符 <50 抛错（由 extractPdfText 触发 OCR 兜底）；
 * 加密 PDF 的密码异常由 extractPdfText 检测转译为「PDF 已加密」。
 * 调用方已保证 45 秒超时；超长文本入提示词时再截取（见 tasks.js 的 16000 字符规则）。 */
async function parsePdfBuffer(buf) {
  /* 延迟加载：仅在真正解析 PDF 时引入，缩短服务启动时间 */
  const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, useSystemFonts: false }).promise;
  let text = "";
  try {
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      text += tc.items.map(it => it.str || "").join(" ") + "\n";
    }
  } finally {
    try { await doc.destroy(); } catch (e) { /* 释放失败不影响结果 */ }
  }
  if (text.replace(/\s/g, "").length < 50) throw new Error("未提取到有效文本（疑似扫描件）");
  return text;
}

/* v1.5 统一提取入口：文字层解析 → 不足 50 字符（扫描件/无文字层）时 OCR 兜底前两页。
 * 返回 { text, source: "extracted"|"ocr" }；OCR 后仍不足/失败 → 抛「OCR 后仍无有效文本」，
 * 调用方按既有降级路径处理（题录卡 + 可见化说明 + 粘贴摘要出路）。
 * 成本控制：OCR 仅在文字层不足时触发（正常 PDF 零开销）；全局并发 1（见 ocr.js）；
 * 单篇 OCR 60 秒超时（超时按降级）；语言包首次 CDN 加载约 15MB（首个扫描件额外 15–30 秒）。 */
async function extractPdfText(buf) {
  let text = null;
  try {
    text = await withTimeout(parsePdfBuffer(buf), 45000, "解析超时");
    return { text, source: "extracted" };
  } catch (e) {
    /* 加密 PDF：渲染不可行，OCR 跳过，直接按加密抛出（调用方给永久口径） */
    const msg = (e && e.message) || "", nm = (e && e.name) || "";
    if (/加密/.test(msg) || /password/i.test(msg) || /password/i.test(nm)) {
      const err = new Error("PDF 已加密"); err.isEncryption = true; throw err;
    }
    /* 其余失败（扫描件文本不足/超时/损坏）→ OCR 兜底 */
  }
  /* v1.5b：OCR 时限可配置（OCR_TIMEOUT_MS），默认 150s——Render 免费层 0.1 CPU
   * 实测单页 tesseract 识别可达 60s+，原 60s 上限在生产全量超时（N19-N25 复现） */
  const ocrTimeout = Number(process.env.OCR_TIMEOUT_MS) || 150000;
  const o = await withTimeout(ocrPdfPages(buf, { maxPages: 2, scale: 2 }), ocrTimeout, "OCR 超时").catch(e => {
    console.error("[OCR 兜底失败]", e && e.message);
    throw e;
  });
  const t = (o && o.text) || "";
  if (t.replace(/\s/g, "").length >= 50) return { text: t, source: "ocr" };
  throw new Error("OCR 后仍无有效文本（疑似扫描件/无文字层）");
}

/* 单篇解析限时（迁移自前端 withTimeout）：超时按失败抛错，由调用方降级 */
function withTimeout(p, ms, msg) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
}

/* ---- BibTeX 字段级解析（迁移自前端 bibValueAt/parseBibtexEntry，无动态正则构造）---- */
function bibValueAt(str, start) {
  const c = str[start];
  if (c === "{") {
    let d = 0;
    for (let i = start; i < str.length; i++) {
      const ch = str[i];
      if (ch === "{") d++;
      else if (ch === "}") { d--; if (!d) return [str.slice(start + 1, i), i + 1]; }
    }
    return [str.slice(start + 1), str.length];
  }
  if (c === '"') {
    const e = str.indexOf('"', start + 1);
    if (e < 0) return [str.slice(start + 1), str.length];
    return [str.slice(start + 1, e), e + 1];
  }
  const m = str.slice(start).match(/^[^,\s}]+/);
  return m ? [m[0], start + m[0].length] : ["", start];
}
function parseBibtexEntry(block) {
  const fields = {};
  const re = /(\w+)\s*=/g; let m;
  while ((m = re.exec(block))) {
    let i = re.lastIndex;
    while (i < block.length && /\s/.test(block[i])) i++;
    if (i >= block.length) break;
    const pair = bibValueAt(block, i);
    fields[m[1].toLowerCase()] = pair[0].replace(/\s+/g, " ").trim();
    re.lastIndex = pair[1];
  }
  return fields;
}

module.exports = { router, assertProject, assertPaper, isRawPdfRef };
