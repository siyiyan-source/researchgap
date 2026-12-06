/* routes/tasks.js —— 分析任务：四段管线（服务端异步执行 + 状态实时落库，核心交付）
 *
 * 管线自 07-MVP.html 忠实迁移：
 *   阶段1 证据抽取（PDF 正文 + 摘要 → 证据卡，并发 ≤3，失败/无文本降级题录卡）
 *   确认点①（默认自动通过；逐步确认模式暂停等待 POST /confirm）
 *   阶段2 主题聚类（一次调用，失败降级单一主题） + 确认点②
 *   阶段3 缺口推导（每主题一次 + 跨主题综合排序一次；三级回救 + 无支撑过滤）
 *   阶段4 选题建议（一次调用）
 * 关键机制与前端一致：标题四级宽松匹配 matchCard、无支撑过滤三层回救、降级题录卡、
 * token 熔断 = 预估 ×1.5、抽取并发 ≤3、JSON 解析/重试 ≤2（共 ≤3 次）。
 *
 * 断点续跑：任一阶段/逐篇完成即持久化（tasks.progress_json），浏览器关闭后任务照跑；
 * 服务重启时进行中任务标记失败（可重新发起），暂停任务可通过 confirm/breaker 接口恢复。
 * 免费额度计次（P1-1/F10）暂未实现，预留于启动入口注释处。 */
const express = require("express");
const { q } = require("../db");
const { requireAuth } = require("./auth");
/* v0.8：补齐 sleep 导入——v0.7 的 waitGate 自愈轮询引用了 sleep 但导入列表遗漏（冒烟复现：
 * 首次轮询即 ReferenceError → 管线 catch → 任务 failed）。sleep 由 routes/llm.js 导出，此处补入解构。 */
const { LLMError, arrOfStr, strList, normalizeBase, validateKeyFormat, estTokens, callJSON, isMock, sleep } = require("./llm");
const { decryptStored } = require("./keys");
const { assertProject, isRawPdfRef } = require("./projects");

const router = express.Router();
router.use(requireAuth);

/* ---- 管线运行时内存态（仅协程调度用，全部真实状态以数据库为准）----
 * running：防止同一任务双协程；stops：用户终止/熔断时的停止标记；waiters：确认点闸门 */
const running = new Set();
const stops = new Set();
const waiters = new Map();

const STATUS_BY_PHASE = { extract: "parsing", cluster: "clustering", gap: "gaps", topic: "topics", done: "done" };
const TERMINAL = new Set(["done", "failed"]);
const ACTIVE_STATUSES = "('queued','parsing','clustering','gaps','topics','paused_ck','paused_breaker')";

/* ================ 启动分析 ================ */
/* POST /api/tasks/start  {project_id, base?, model?, lang?, step_mode?}
 * 校验：项目归属 → 已有文献 → 无活跃任务（单项目仅允许一个）→ Key 已保存且可解密、格式正确（mock 同样校验，绝不绕过） */
router.post("/start", async (req, res, next) => {
  try {
    const projectId = Number(req.body.project_id);
    if (!projectId) return res.status(400).json({ error: "缺少 project_id" });
    req.params.id = projectId;
    const proj = await assertProject(req, res); if (!proj) return;

    /* v1.3 评审账号：锁定优先于一切 Key 路径——locked 账号无论 BYOK 还是平台 Key 一律 403 */
    const ur = await q("SELECT is_review, locked, free_quota FROM users WHERE id = $1", [req.user.id]);
    const urow = ur.rows[0] || {};
    const isReview = !!urow.is_review;
    if (urow.locked)
      return res.status(403).json({ error: "免费次数已用完，请联系提供者" });

    const active = await q(`SELECT id FROM tasks WHERE project_id = $1 AND status IN ${ACTIVE_STATUSES}`, [projectId]);
    if (active.rows.length)
      return res.status(409).json({ error: "该项目已有进行中的分析任务（同一项目同时仅允许一个活跃任务）" });

    const papers = await q(
      "SELECT id, title, source_type, lang, size, status, abstract, file_ref FROM papers WHERE project_id = $1 ORDER BY id", [projectId]);
    if (!papers.rows.length) return res.status(400).json({ error: "请先添加文献" });

    /* Key 校验（v1.3 分支）：评审账号用平台 Key（PLATFORM_KEY 环境变量，绝不入代码/回传），
     * 不要求 BYOK Key；未配置 PLATFORM_KEY → 500 明确报错不静默。
     * 普通账号维持 BYOK：服务端解密校验，明文仅驻留内存协程（mock 同样校验，绝不绕过）。 */
    let stBase = null, stModel = null;
    if (isReview) {
      if (!process.env.PLATFORM_KEY)
        return res.status(500).json({ error: "平台 Key 未配置，请联系提供者" });
    } else {
      const keyRow = await q("SELECT key_enc, iv, tag, config FROM api_keys WHERE user_id = $1", [req.user.id]);
      const plain = keyRow.rows.length ? decryptStored(keyRow.rows[0]) : "";
      const fmtErr = validateKeyFormat(plain);
      if (fmtErr) return res.status(400).json({ error: fmtErr });
      const cfg0 = (keyRow.rows[0] && keyRow.rows[0].config) || {};
      stBase = cfg0.base; stModel = cfg0.model;
    }

    const cfg = stBase !== null || stModel !== null ? { base: stBase, model: stModel } : {};
    const base = normalizeBase(req.body.base || cfg.base || "https://api.deepseek.com/v1");
    const model = String(req.body.model || cfg.model || "deepseek-chat").trim();
    const lang = req.body.lang === "英文" ? "英文" : "中文";
    if (!isMock() && !base) return res.status(400).json({ error: "请先配置接口地址" });

    /* 计次口径（PRD §6.4）：整批任务成功启动进入解析阶段即计 1 次——
     * 免费额度计数属 P1-1/F10，本批次暂不实现，此处预留接入点 */

    const n = papers.rows.length;
    const estimate = estTokens(n);
    /* v0.3（冒烟 T13）：step_mode 严格归一——仅 true / 1 / "step" 视为逐步确认模式；
     * false / "auto" / 省略一律按自动模式。此前 !!req.body.step_mode 会把字符串 "auto"
     * （前端契约惯例值）误判为真，导致自动模式任务卡在 paused_ck 等确认。 */
    const stepMode = req.body.step_mode === true || req.body.step_mode === 1 || req.body.step_mode === "step";
    /* 任务内存态 st：与数据库 progress_json 一一对应，逐阶段/逐篇落库 */
    const st = {
      base, model, lang, step_mode: stepMode,
      is_review: isReview, /* v1.3：评审账号管线用 PLATFORM_KEY（runPipeline 据此分支），随进度持久化、重启恢复仍生效 */
      phase: "extract",
      estimate, breakerLimit: Math.round(estimate * 1.5),
      usage: { calls: 0, prompt: 0, completion: 0, total: 0 },
      papers: {}, cards: {}, themes: null, themeGaps: {}, gaps: null, topics: null,
      filteredGaps: 0, filteredGapTitles: [],
      stageDone: {}, c1: false, c2: false, breakerInfo: null,
    };
    /* 逐篇初始状态：PDF 无可用正文（上传解析失败留存原文 pdfraw:/无 file_ref）按降级题录卡入场；其余排队。
     * v1.1：留存原文的降级篇在任务里仍按题录参与分析，用户可在清单「重试解析」后再发起新分析 */
    for (const pp of papers.rows) {
      if (pp.source_type === "PDF 全文" && (!pp.file_ref || isRawPdfRef(pp.file_ref))) {
        st.papers[pp.id] = { status: "degraded", degraded: true, note: isRawPdfRef(pp.file_ref) ? "解析失败（原文已留存，可在清单重试解析），按题录参与分析" : "PDF 原文文本不可用（原文已按隐私策略清理），按题录参与分析" };
        st.cards[pp.id] = { title: pp.title, degraded: true, abstract: pp.abstract || "", note: "原文缺失，仅以题录+摘要参与后续分析" };
        await q("UPDATE papers SET status = '已降级' WHERE id = $1", [pp.id]);
      } else {
        st.papers[pp.id] = { status: "queued", degraded: false, note: "" };
      }
    }

    const ins = await q(
      `INSERT INTO tasks (project_id, status, stage, progress_json, started_at)
       VALUES ($1, 'queued', 'queued', $2, now()) RETURNING id`,
      [projectId, JSON.stringify(st)]);
    const taskId = ins.rows[0].id;

    /* v1.3 评审账号额度：任务启动成功即扣 1 次；扣至 ≤0 置 locked（原子更新，SET 表达式读旧值，
     * locked=(free_quota-1<=0) 等价于「扣减后 ≤0 即锁定」）。失败任务不扣（未走到此处）。 */
    let remainQuota = null, nowLocked = false;
    if (isReview) {
      const dq = await q(
        `UPDATE users SET free_quota = free_quota - 1, locked = (free_quota - 1 <= 0)
          WHERE id = $1 AND locked = false RETURNING free_quota, locked`,
        [req.user.id]);
      if (dq.rows.length) { remainQuota = dq.rows[0].free_quota; nowLocked = dq.rows[0].locked; }
    }
    /* 重置上一轮的逐篇状态展示（新任务从排队开始）。
     * v1.1：排除留存原文（pdfraw:）的降级篇——它们虽 file_ref 非空但仍是降级态，
     * 不能被本句翻回「已接收」（否则清单状态与 progress_json 不一致） */
    await q(`UPDATE papers SET status = '已接收' WHERE project_id = $1 AND status IN ('已抽取','已降级') AND file_ref IS NOT NULL AND file_ref NOT LIKE 'pdfraw:%'`, [projectId]);

    /* 服务端异步执行：HTTP 响应立即返回，管线在后台照跑（浏览器可关闭） */
    runPipeline(taskId).catch(e => console.error("[pipeline] 启动异常 task", taskId, e && e.message));
    res.status(201).json({
      task_id: taskId, status: "queued",
      estimate, breaker_limit: st.breakerLimit,
      papers: n, mock: isMock(),
      free_quota: remainQuota, locked: nowLocked, /* v1.3：评审账号扣减后余量（普通账号为 null） */
    });
  } catch (e) { next(e); }
});

/* ================ 状态与结果查询 ================ */

/* GET /api/tasks/:id/status —— 前端轮询接口（≤5 秒间隔即可，NF2） */
router.get("/:id/status", async (req, res, next) => {
  try {
    const task = await loadTask(req.params.id, req.user.id);
    if (!task) return res.status(404).json({ error: "任务不存在" });
    const st = task.progress;
    const papers = st.papers || {};
    const stats = { done: 0, degraded: 0, waiting: 0 };
    Object.values(papers).forEach(r => {
      if (r.status === "done") stats.done++;
      else if (r.status === "degraded") stats.degraded++;
      else stats.waiting++;
    });
    res.json({
      task_id: task.id, project_id: task.project_id,
      status: task.status, stage: st.phase || task.stage,
      error: task.error || null,
      started_at: task.started_at, finished_at: task.finished_at,
      progress: {
        papers, usage: st.usage || { calls: 0, prompt: 0, completion: 0, total: 0 },
        estimate: st.estimate, breaker_limit: st.breakerLimit,
        breaker_info: st.breakerInfo || null,
        step_mode: !!st.step_mode, stage_done: st.stageDone || {}, c1: !!st.c1, c2: !!st.c2,
        themes: st.themes || null,
        stats,
        gaps_summary: (st.gaps || []).map(g => ({ title: g.title, good: g.good, bad: g.bad, weak: g.weak })),
        topics_count: (st.topics || []).length,
        filtered_gaps: st.filteredGaps || 0,
      },
    });
  } catch (e) { next(e); }
});

/* GET /api/tasks/:id/result —— 完成后取三项产出（缺口报告/选题清单/证据卡+主题） */
router.get("/:id/result", async (req, res, next) => {
  try {
    const task = await loadTask(req.params.id, req.user.id);
    if (!task) return res.status(404).json({ error: "任务不存在" });
    const r = await q("SELECT data FROM results WHERE task_id = $1", [task.id]);
    if (!r.rows.length)
      return res.status(409).json({ error: "任务尚未产出结果", status: task.status });
    res.json({ task_id: task.id, status: task.status, ...r.rows[0].data });
  } catch (e) { next(e); }
});

/* ================ 暂停恢复 ================ */

/* POST /api/tasks/:id/confirm —— 逐步确认模式：确认点（解析后/聚类后）继续
 * v0.7（冒烟 N2）分级响应，消除「假 200」：
 * ① 闸门已注册 → 幂等唤醒（重复 confirm 无副作用，返回 ok + note）；
 * ② 无闸门但协程在跑 → 闸门处于注册/清理的毫秒级瞬间 → 409 请重试（v0.6 及以前此处返回假 200）；
 * ③ 无闸门且协程不在 → 服务重启后协程丢失 → 重启管线（自动跳过已完成阶段），200 + recovered */
router.post("/:id/confirm", async (req, res, next) => {
  try {
    const task = await loadTask(req.params.id, req.user.id);
    if (!task) return res.status(404).json({ error: "任务不存在" });
    if (task.status !== "paused_ck")
      return res.status(409).json({ error: "任务不在确认点暂停状态", status: task.status });
    const w = waiters.get(task.id);
    if (w) {
      const first = !w.consumed;
      w.consumed = true;
      w.resolve();               /* 唤醒闸门；promise 已决时 resolve 为幂等 no-op */
      return res.json({ ok: true, ...(first ? {} : { note: "确认点已处理（幂等）" }) });
    }
    if (running.has(task.id))
      return res.status(409).json({ error: "确认点闸门未就绪，请稍后重试", status: task.status });
    runPipeline(task.id).catch(e => console.error("[pipeline] 恢复异常", task.id, e && e.message));
    res.json({ ok: true, recovered: true });
  } catch (e) { next(e); }
});

/* POST /api/tasks/:id/breaker  {action: "continue"|"abort"}
 * 熔断处理（迁移自前端 breakerContinue/breakerAbort）：继续=熔断线放宽一档（再加一个预估量）；终止=保留部分结果 */
router.post("/:id/breaker", async (req, res, next) => {
  try {
    const task = await loadTask(req.params.id, req.user.id);
    if (!task) return res.status(404).json({ error: "任务不存在" });
    if (task.status !== "paused_breaker")
      return res.status(409).json({ error: "任务不在熔断暂停状态", status: task.status });
    const st = task.progress;
    if (req.body.action === "continue") {
      st.breakerLimit = st.usage.total + st.estimate; /* 放宽一档：已耗 + 一个预估量 */
      st.breakerInfo = null;
      /* v0.9（冒烟 I26）：熔断恢复即视为用户已明确「继续分析」——置 skipCkpt，
       * 恢复后不再在确认点重复暂停（否则 step 模式下被打断在抽取段的任务，
       * continue 后会立即重回 paused_ck 等确认点①，任务永远到不了 done）。
       * 与 MVP 行为的差异及依据见 API.md 附录 B-7。 */
      st.skipCkpt = true;
      await saveTask(task);
      runPipeline(task.id).catch(e => console.error("[pipeline] 熔断恢复异常", task.id, e && e.message));
      return res.json({ ok: true, breaker_limit: st.breakerLimit });
    }
    if (req.body.action === "abort") {
      stops.add(task.id);
      await finalizePartial(task, st, "任务已终止（用户操作），已保留部分结果");
      return res.json({ ok: true, status: "failed", partial: true });
    }
    res.status(400).json({ error: "action 必须为 continue 或 abort" });
  } catch (e) { next(e); }
});

/* ================ 数据装载与持久化 ================ */

/* 装载任务（带用户归属校验）；progress_json 反序列化到 row.progress */
async function loadTask(taskId, userId) {
  const r = await q(
    `SELECT t.*, pr.user_id FROM tasks t JOIN projects pr ON pr.id = t.project_id
      WHERE t.id = $1 AND pr.user_id = $2 AND pr.deleted_at IS NULL`, [taskId, userId]);
  const row = r.rows[0];
  if (!row) return null;
  row.progress = row.progress_json || {};
  return row;
}
/* 管线内部装载（协程自身调用，无需归属过滤；deleted 项目任务随协程自然结束） */
async function loadTaskInternal(taskId) {
  const r = await q(
    `SELECT t.*, pr.user_id FROM tasks t JOIN projects pr ON pr.id = t.project_id
      WHERE t.id = $1`, [taskId]);
  const row = r.rows[0];
  if (!row) return null;
  row.progress = row.progress_json || {};
  return row;
}
async function loadPapers(projectId) {
  const r = await q(
    "SELECT id, title, source_type, lang, size, status, abstract, file_ref, ocr FROM papers WHERE project_id = $1 ORDER BY id", [projectId]);
  return r.rows;
}

/* 状态落库：status 未显式指定时按当前阶段折算；每阶段/逐篇完成后调用（断点续跑的持久化点） */
async function saveTask(task, statusOverride) {
  const st = task.progress;
  const status = statusOverride || STATUS_BY_PHASE[st.phase] || "queued";
  task.status = status;
  if (statusOverride === "failed" && !task.error) task.error = "未知错误";
  await q(
    `UPDATE tasks SET status = $1, stage = $2, progress_json = $3, error = $4,
       started_at = COALESCE(started_at, $5), finished_at = $6 WHERE id = $7`,
    [status, st.phase || "queued", JSON.stringify(st), task.error || null, task.started_at,
     TERMINAL.has(status) ? new Date().toISOString() : null, task.id]);
  /* 终态：清空本项目文献的正文暂存（数据库只保留题录与分析结果） */
  if (TERMINAL.has(status))
    await q("UPDATE papers SET file_ref = NULL WHERE project_id = $1", [task.project_id]);
}

/* 单篇状态同步到 papers 表（项目详情页可见） */
async function syncPaper(pp, status) {
  if (pp.status !== status) { pp.status = status; await q("UPDATE papers SET status = $1 WHERE id = $2", [status, pp.id]); }
}

/* ================ 管线主体（可续跑：重新进入时跳过已完成阶段） ================ */

async function runPipeline(taskId) {
  if (running.has(taskId)) return;
  running.add(taskId); stops.delete(taskId);
  let task = null;
  try {
    task = await loadTaskInternal(taskId);
    if (!task || TERMINAL.has(task.status)) return;
    task.papers = await loadPapers(task.project_id);
    const st = task.progress;
    if (!st.stageDone) st.stageDone = {};
    if (!st.usage) st.usage = { calls: 0, prompt: 0, completion: 0, total: 0 };
    /* v0.3：布尔严格归一（防历史库/旧值把自动模式误判为逐步确认） */
    st.step_mode = st.step_mode === true;
    /* v0.9（冒烟 I18）：重启恢复分支的确认标记补齐——
     * step 模式任务暂停于确认点①→服务重启（waiter 随进程丢失）→confirm① 走恢复分支重启管线，
     * 此时 stageDone.extract 已置、ckptGate(1) 被整体跳过，c1 永远不会被置位，
     * 确认点②暂停时 progress.c1=false 与「用户已确认过①」的事实不符。
     * 恢复分支由 confirm 触发（用户确认动作），阶段已完成而标记未落的一律视为已确认。 */
    if (st.stageDone.extract && !st.c1) st.c1 = true;
    if (st.stageDone.cluster && !st.c2) st.c2 = true;
    /* 明文 Key 仅驻留本协程内存（与前端 SESSION_KEYS 语义一致），不落库、不回传。
     * v1.3 分支：评审账号（st.is_review，随 progress_json 持久化、重启恢复仍生效）
     * 用平台 Key（PLATFORM_KEY 环境变量）跑，不计入/不依赖 BYOK；未配置 → 明确失败不静默。
     * locked 只在 start 拦截——已有暂停任务的恢复路径不扣额度，评审账号恢复仍走平台 Key。 */
    if (st.is_review) {
      task.keyPlain = process.env.PLATFORM_KEY || "";
      if (!task.keyPlain) {
        task.error = "平台 Key 未配置，请联系提供者";
        await saveTask(task, "failed");
        return;
      }
    } else {
      const keyRow = await q("SELECT key_enc, iv, tag FROM api_keys WHERE user_id = $1", [task.user_id]);
      task.keyPlain = keyRow.rows.length ? decryptStored(keyRow.rows[0]) : "";
      if (!task.keyPlain) {
        task.error = "Key 已失效（已删除或无法解密），请回配置页重新填写后再发起分析";
        await saveTask(task, "failed");
        return;
      }
    }
    try {
      if (!st.stageDone.extract) {
        await stageExtract(task, st);
        st.stageDone.extract = true; st.phase = "cluster";
        await saveTask(task);
        await ckptGate(task, st, 1);
      }
      if (stops.has(taskId)) return;
      if (!st.stageDone.cluster) {
        await stageCluster(task, st);
        st.stageDone.cluster = true; st.phase = "gap";
        await saveTask(task);
        await ckptGate(task, st, 2);
      }
      if (stops.has(taskId)) return;
      if (!st.stageDone.gap) {
        await stageGaps(task, st);
        st.stageDone.gap = true; st.phase = "topic";
        await saveTask(task);
      }
      if (stops.has(taskId)) return;
      if (!st.stageDone.topic) {
        await stageTopics(task, st);
        st.stageDone.topic = true; st.phase = "done";
        await saveTask(task);
      }
      await finishRun(task, st);
    } catch (e) {
      await handlePipelineError(task, st, e);
    }
  } catch (e) {
    /* 统一兜底：管线任何未被内层捕获的异常在此收敛，避免进程崩溃 */
    console.error("[pipeline] 未捕获异常 task", taskId, e && e.message);
    if (task && !TERMINAL.has(task.status)) {
      task.progress.phase = "done";
      task.error = (e && e.message) || "未知错误";
      try { await finalizePartial(task, task.progress, task.error); } catch (e2) { console.error("[pipeline] 兜底失败", e2 && e2.message); }
    }
  } finally {
    running.delete(taskId);
  }
}

/* 管线异常分类处理（迁移自前端 runPipeline 的 catch 分支）：
 * breaker → 暂停待确认；abort → 终止保留部分结果；其余 → 失败（已产出部分保留） */
async function handlePipelineError(task, st, e) {
  if (e && e.kind === "breaker") {
    stops.add(task.id); /* 阻止并发池中的残余调用继续消耗 token */
    st.breakerInfo = { used: st.usage.total, limit: st.breakerLimit, estimate: st.estimate };
    await saveTask(task, "paused_breaker");
  } else if (e && e.kind === "abort") {
    await finalizePartial(task, st, "任务已终止（用户操作），已保留部分结果");
  } else {
    task.error = (e && e.message) || "未知错误";
    await finalizePartial(task, st, task.error);
  }
}

/* 确认点闸门（迁移自前端 ckptGate）：逐步确认模式暂停等用户；默认模式自动通过。
 * v0.7（冒烟 N2）修复「confirm② 返回 200 但闸门未唤醒、任务永久挂 paused_ck」的竞态：
 * 原实现先落库 paused_ck 再注册 waiter——confirm 恰落入两步之间的窗口时读到 paused_ck、
 * waiters.get 为空 → 走重启管线分支 → 被 running 防重入早退 → 假 200，原协程永无人唤醒。
 * 三层修复组合：
 * ① 先注册 waiter 再落库 paused_ck——不变式「库中可见 paused_ck ⟹ 本进程已注册闸门」，confirm 永不空窗；
 * ② 挂起期间每 500ms 自愈轮询 DB——任何丢失的唤醒（状态已离开 paused_ck）自行放行，任务行被删则按终止抛 abort；
 * ③ confirm 路由分级响应：有 waiter 幂等唤醒；无 waiter 且协程在跑（注册/清理瞬间）→ 409 请重试，不再假 200；
 *    无 waiter 且协程不在（服务重启）→ 重启管线恢复。 */
async function ckptGate(task, st, n) {
  /* v1.0（冒烟 I18/I26 二轮复现）：补上「已确认过」检查——恢复/重入场景下确认点曾被确认
   * （st.c1/c2 已为 true）时直接放行，不得重复暂停。缺陷链：step 任务暂停于确认点①（c1=false）
   * → 服务重启 → confirm① 走恢复分支 → runPipeline 补齐 c1=true → 管线重入 ckptGate(1)，
   * 旧条件（只查 step_mode/skipCkpt）不查 c 标记 → 再次 paused_ck（确认点①重停、确认次数翻倍，
   * 后续断言 c1/cluster/themes/result 全乱）。语义：用户已确认过的确认点，恢复重入自动通过。
   * 常规流首次到达时 c 本为 false，不受影响。 */
  if (!st.step_mode || st.skipCkpt || st["c" + n]) { st["c" + n] = true; await saveTask(task); return; }
  const waiter = { resolve: null, reject: null, consumed: false };
  const gatePromise = new Promise((resolve, reject) => { waiter.resolve = resolve; waiter.reject = reject; });
  waiters.set(task.id, waiter); /* ① 先注册闸门 */
  await saveTask(task, "paused_ck"); /* 状态驱动暂停：status=paused_ck，前端轮询据此展示确认操作 */
  try {
    await waitGate(task, waiter, gatePromise);
  } finally {
    waiters.delete(task.id);
    st["c" + n] = true;
    await saveTask(task); /* 恢复运行状态（按阶段折算） */
  }
}

/* 闸门等待 + 自愈轮询（v0.7）：gatePromise 正常由 confirm 唤醒；
 * 轮询兜底任何丢失的唤醒——状态已离开 paused_ck 即视为已确认放行；
 * 任务行消失（项目被级联删除）则按用户终止抛 abort，交由管线异常处理收敛 */
async function waitGate(task, waiter, gatePromise) {
  let settled = false;
  gatePromise.then(() => { settled = true; }, () => { settled = true; });
  while (!settled) {
    await sleep(500);
    if (settled) break;
    const r = await q("SELECT status FROM tasks WHERE id = $1", [task.id]);
    const row = r.rows[0];
    if (!row) {
      waiter.consumed = true;
      waiter.reject(new LLMError("abort", "任务已被删除，确认点终止"));
      break;
    }
    if (row.status !== "paused_ck") {
      waiter.consumed = true;
      waiter.resolve(); /* 自愈：外部已改变状态（唤醒丢失兜底），放行 */
      break;
    }
  }
  return gatePromise;
}

/* ================ 阶段 1：逐篇证据抽取（并发 ≤3，失败降级题录卡） ================ */
async function stageExtract(task, st) {
  st.phase = "extract";
  await saveTask(task);
  /* ① PDF 正文在「上传时」已由服务端解析并暂存 file_ref；此处仅对账：
   * 无正文的 PDF 篇直接落降级题录卡；有正文的篇标记就绪。
   * （与前端行为的差异及理由见 API.md 附录：上传时解析失败的篇在任务里也保持可对账） */
  for (const pp of task.papers) {
    if (stops.has(task.id)) return;
    if (pp.source_type !== "PDF 全文") continue;
    const run = st.papers[pp.id];
    if (run && (run.status === "done" || run.status === "degraded")) continue; /* 续跑/熔断恢复不重跑 */
    if (pp.file_ref && !isRawPdfRef(pp.file_ref)) {
      run.status = "parse"; run.note = "正文已就绪（上传时解析，原文缓冲已丢弃）";
    } else {
      run.status = "degraded"; run.degraded = true;
      run.note = run.note || (isRawPdfRef(pp.file_ref) ? "解析失败（原文已留存，可在清单重试解析），按题录参与分析" : "原文缺失（解析失败/已失效），按题录参与分析");
      if (!st.cards[pp.id]) st.cards[pp.id] = { title: pp.title, degraded: true, abstract: pp.abstract || "", note: run.note };
      await syncPaper(pp, "已降级");
      await saveTask(task);
    }
  }
  /* ② 逐篇证据抽取（并发 ≤3） */
  await pool(task.papers, 3, async (pp) => {
    if (stops.has(task.id)) return;
    const run = st.papers[pp.id];
    if (run && (run.status === "done" || run.status === "degraded")) return; /* 续跑跳过已完成篇 */
    const abs = pp.abstract || "";
    /* v1.1：留存原文（pdfraw:）不是可用文本——按无正文处理（降级），不误当正文入提示词 */
    const fullText = (pp.source_type === "PDF 全文" && pp.file_ref && !isRawPdfRef(pp.file_ref)) ? pp.file_ref : "";
    /* 超长正文截取 ≤16000 字符入提示词并标注节选（服务端规则；前端 MVP 为 4000 字符） */
    const truncated = fullText.length > 16000;
    const pdfTxt = truncated ? fullText.slice(0, 16000) : fullText;
    if (!abs && !pdfTxt) {
      run.status = "degraded"; run.degraded = true;
      run.note = "无可用文本（无摘要且未解析出内容），已降级为题录卡";
      st.cards[pp.id] = { title: pp.title, degraded: true, abstract: "", note: "缺少可用文本，仅以标题参与分析" };
      await syncPaper(pp, "已降级");
      await saveTask(task);
      return;
    }
    run.status = "extract"; run.note = "证据抽取中…";
    await syncPaper(pp, "抽取中");
    await saveTask(task);
    try {
      const j = await callJSON({
        label: "extract", meta: { title: pp.title, abstract: abs },
        base: st.base, key: task.keyPlain, model: st.model, lang: st.lang,
        task: taskView(st), isStopped: () => stops.has(task.id),
        messages: extractMessages(pp, abs, pdfTxt, truncated, st.lang),
      }, v => v && typeof v === "object" && !Array.isArray(v) && (v.research_question || v.method || (v.key_findings && v.key_findings.length)));
      st.cards[pp.id] = normalizeCard(j, pp);
      run.status = "done"; run.note = "证据卡已生成";
      await syncPaper(pp, "已抽取");
    } catch (e) {
      if (e.kind === "breaker" || e.kind === "abort") throw e;
      run.status = "degraded"; run.degraded = true;
      run.note = "证据抽取失败（" + e.kind + "，含重试），降级为题录卡";
      st.cards[pp.id] = { title: pp.title, degraded: true, abstract: abs, note: "抽取失败，仅以题录+摘要参与后续分析" };
      await syncPaper(pp, "已降级");
    }
    await saveTask(task); /* 逐篇完成即持久化：浏览器关闭/服务重启不丢进度 */
  }, () => stops.has(task.id));
}

/* ================ 阶段 2：主题聚类（一次调用）；失败降级为单一主题 ================ */
async function stageCluster(task, st) {
  st.phase = "cluster";
  await saveTask(task);
  const cards = cardsList(st);
  if (!cards.length) throw new LLMError("reject", "没有可用的证据卡，无法继续聚类");
  let j = null;
  try {
    j = await callJSON({
      label: "cluster", meta: { titles: cards.map(c => c.title) },
      base: st.base, key: task.keyPlain, model: st.model, lang: st.lang,
      task: taskView(st), isStopped: () => stops.has(task.id),
      messages: clusterMessages(cards, st.lang),
    }, v => v && Array.isArray(v.themes) && v.themes.length);
  } catch (e) {
    if (["breaker", "abort", "auth", "notfound"].includes(e.kind)) throw e;
  }
  st.themes = j ? normalizeThemes(j.themes, cards)
    : [{ name: "全部文献", papers: cards.map(c => c.title), summary: "聚类调用失败，已降级为单一主题，不影响后续缺口推导。" }];
  await saveTask(task);
}

/* ================ 阶段 3：缺口推导（每主题一次 + 跨主题综合排序一次，主题并发 2） ================ */
async function stageGaps(task, st) {
  st.phase = "gap";
  await saveTask(task);
  const themes = st.themes || [];
  st.themeGaps = {};
  await pool(themes, 2, async (th, i) => {
    if (stops.has(task.id)) return;
    const thCards = cardsInTheme(th, st);
    try {
      const j = await callJSON({
        label: "gap", meta: { theme: th.name, titles: thCards.map(c => c.title) },
        base: st.base, key: task.keyPlain, model: st.model, lang: st.lang,
        task: taskView(st), isStopped: () => stops.has(task.id),
        messages: gapMessages(th, thCards, st.lang),
      }, v => v && Array.isArray(v.gaps));
      st.themeGaps[i] = normalizeGaps(j.gaps, th.name);
    } catch (e) {
      if (e.kind === "breaker" || e.kind === "abort") throw e;
      st.themeGaps[i] = []; /* 单主题失败不阻塞其余主题 */
    }
    await saveTask(task);
  }, () => stops.has(task.id));
  if (stops.has(task.id)) return;
  const all = Object.keys(st.themeGaps).sort((a, b) => a - b).reduce((acc, k) => acc.concat(st.themeGaps[k]), []);
  if (!all.length) { st.gaps = []; await saveTask(task); return; }
  /* 跨主题综合排序一次；失败则按主题顺序直接合并 */
  try {
    const j = await callJSON({
      label: "synth", meta: { gaps: all },
      base: st.base, key: task.keyPlain, model: st.model, lang: st.lang,
      task: taskView(st), isStopped: () => stops.has(task.id),
      messages: synthMessages(all, st.lang),
    }, v => v && Array.isArray(v.gaps));
    st.gaps = normalizeGaps(j.gaps, "综合");
  } catch (e) {
    if (e.kind === "breaker" || e.kind === "abort") throw e;
    st.gaps = all;
  }
  /* 三层回救（迁移自前端 recoverEvidence）：综合段可能丢失/削弱 evidence_titles——
   * a) 缺口自带 evidence_titles 且可匹配 → 直接采信；
   * b) 回退一：从结论文本中提到的文献标题（归一化子串 ≥8 字）回补；
   * c) 回退二：按缺口标题回溯综合前的来源候选（归一化子串/≥12 公共前缀），继承其支撑。
   * 三层均无支撑的缺口才进入过滤（保证 F4：无支撑结论不得出现） */
  const cardsAll = cardsList(st);
  const recoverEvidence = (g) => {
    if (g.evidence_titles.length && g.evidence_titles.some(t => matchCard(cardsAll, t))) return true;
    const concl = normTitle(g.conclusion);
    const fromConcl = cardsAll.filter(c => { const nt = normTitle(c.title); return nt.length >= 8 && concl.includes(nt); });
    if (fromConcl.length) { g.evidence_titles = fromConcl.map(c => c.title).slice(0, 10); return true; }
    const src = all.find(cd => {
      const a = normTitle(cd.title), b = normTitle(g.title);
      if (!a || !b) return false;
      if (a.includes(b) || b.includes(a)) return true;
      const lim = Math.min(a.length, b.length); let n = 0;
      while (n < lim && a[n] === b[n]) n++;
      return n >= 12;
    });
    if (src && src.evidence_titles && src.evidence_titles.length) {
      g.evidence_titles = src.evidence_titles.slice(0, 10);
      if (src.contradiction_titles && src.contradiction_titles.length && !g.contradiction_titles.length)
        g.contradiction_titles = src.contradiction_titles.slice(0, 10);
      return true;
    }
    return false;
  };
  st.gaps.forEach(g => {
    recoverEvidence(g);
    g.good = g.evidence_titles.length; g.bad = g.contradiction_titles.length;
    g.weak = g.good <= 1 || g.judgment === "薄弱";
  });
  /* 弱证据降权：强证据在前（支持数-矛盾数×2 降序），弱证据垫底 */
  st.gaps.sort((a, b) => (a.weak - b.weak) || ((b.good - b.bad * 2) - (a.good - a.bad * 2)));
  /* F4：三层回救后仍零支撑的缺口剔除；保留计数与被剔样本便于调参 */
  const kept = [], dropped = [];
  st.gaps.forEach(g => {
    if (g.evidence_titles.some(t => matchCard(cardsAll, t))) kept.push(g);
    else dropped.push({ title: g.title, evidence_titles: g.evidence_titles.slice(0, 5) });
  });
  st.gaps = kept;
  st.filteredGaps = dropped.length;
  st.filteredGapTitles = dropped.map(d => d.title).slice(0, 20);
  if (st.filteredGaps > 0)
    console.log("[缺口过滤] 剔除 " + st.filteredGaps + " 条无支撑缺口（调参样本）：", st.filteredGapTitles);
  await saveTask(task);
}

/* ================ 阶段 4：选题建议（一次调用）；失败不阻塞整体完成 ================ */
async function stageTopics(task, st) {
  st.phase = "topic";
  await saveTask(task);
  const cards = cardsList(st), gaps = st.gaps || [];
  try {
    const j = await callJSON({
      label: "topics", meta: { gaps },
      base: st.base, key: task.keyPlain, model: st.model, lang: st.lang,
      task: taskView(st), isStopped: () => stops.has(task.id),
      messages: topicsMessages(gaps, cards, st.lang),
    }, v => v && Array.isArray(v.topics));
    st.topics = normalizeTopics(j.topics);
  } catch (e) {
    if (e.kind === "breaker" || e.kind === "abort") throw e;
    st.topics = []; /* 选题失败不阻塞整体完成，结果页将提示 */
  }
  await saveTask(task);
}

/* ================ 收尾 ================ */

/* D4-2 抽取终态对账（迁移自前端 reconcilePapers）：进入收尾前，任何未落到终态的篇目
 * 自动标降级并补中性说明与题录卡，保证「文献数 vs 证据卡数」可对账、无静默丢失。
 * v0.9（冒烟 I22）：空值防御——task.papers 仅在 runPipeline 内装载；路由层（熔断 abort）
 * 直接调 finalizePartial 时为 undefined，原 forEach 即抛 TypeError → 500，partial 结果全部落空。
 * 现统一在收尾入口按需装载，并对 st.papers/st.cards 缺项兜底，保证任何阶段都能落 partial。 */
async function reconcilePapers(task, st) {
  if (!Array.isArray(task.papers)) task.papers = await loadPapers(task.project_id);
  task.papers.forEach(pp => {
    const run = st.papers[pp.id];
    const fin = run && (run.status === "done" || run.status === "degraded");
    if (!fin) {
      st.papers[pp.id] = { status: "degraded", degraded: true, note: "本轮未完成抽取对账，自动按题录卡参与分析" };
      if (!st.cards[pp.id]) st.cards[pp.id] = { title: pp.title, degraded: true, abstract: pp.abstract || "", note: "抽取对账缺失，自动降级为题录卡" };
    }
  });
}

/* 完成：结果结构写入 results 表（可重复查看）；正文暂存清空（saveTask 终态分支） */
async function finishRun(task, st) {
  await reconcilePapers(task, st);
  st.phase = "done";
  await saveTask(task, "done");
  await writeResults(task, st, false);
}

/* 提前终止/失败：只要有已产出的证据卡即保留 partial 结果供结果页查看 */
async function finalizePartial(task, st, errMsg) {
  await reconcilePapers(task, st);
  task.error = errMsg;
  st.phase = "done";
  await saveTask(task, "failed");
  const cards = cardsList(st);
  if (cards.length) await writeResults(task, st, true);
}

/* 结果对象（与前端 results 结构字段一致，另以 partial 标记提前终止） */
async function writeResults(task, st, partial) {
  const data = {
    cards: cardsList(st), themes: st.themes || [], gaps: st.gaps || [], topics: st.topics || [],
    filtered_gaps: st.filteredGaps || 0, filtered_gap_titles: st.filteredGapTitles || [],
    usage: { ...st.usage }, model: st.model, base: st.base, lang: st.lang,
    estimate: st.estimate, partial, finished_at: new Date().toISOString(),
  };
  await q(
    `INSERT INTO results (task_id, data) VALUES ($1, $2)
     ON CONFLICT (task_id) DO UPDATE SET data = $2`,
    [task.id, JSON.stringify(data)]);
}

/* ================ 工具：有限并发池（迁移自前端 pool） ================
 * 按 limit 并发执行 worker；worker 抛错整体 reject（首个拒绝向上抛，其余在途拒绝就地消化）；
 * isStopped 为真时不再取新任务（熔断/终止时在途调用自然收敛） */
async function pool(items, limit, worker, isStopped) {
  let i = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (i < items.length) {
      if (isStopped && isStopped()) return;
      const idx = i++;
      await worker(items[idx], idx);
    }
  });
  runners.forEach(r => r.catch(() => {}));
  await Promise.all(runners);
}

/* ================ 结果结构归一化与标题匹配（迁移自前端，逐函数忠实） ================ */

function cardsList(st) { return Object.keys(st.cards || {}).map(k => st.cards[k]); }
function cardsInTheme(theme, st) { return theme.papers.map(t => matchCard(cardsList(st), t)).filter(Boolean); }
function taskView(st) { return { usage: st.usage, breakerLimit: st.breakerLimit }; }

/* 标题归一化：仅保留字母/数字/CJK（去空白、中英文标点、符号），转小写 */
function normTitle(s) {
  try { return String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""); }
  catch (e) { return String(s || "").toLowerCase().replace(/[^0-9a-z一-龥぀-ヿ가-힯]/g, ""); }
}
/* 标题模糊匹配（四级宽松策略）：① 原文精确 → ② 归一化相等 → ③ 归一化子串互含（短串 ≥8 字防误配）
 * → ④ 归一化公共前缀 ≥12 字（作者前缀/轻微改写类变体兜底，取最长者）。
 * 供证据锚点/主题归组/选题支撑/无支撑缺口过滤共用 */
function matchCard(cards, t) {
  if (!t) return null;
  let c = cards.find(x => x.title === t);
  if (c) return c;
  const want = normTitle(t);
  if (!want) return null;
  c = cards.find(x => normTitle(x.title) === want);
  if (c) return c;
  c = cards.find(x => {
    const a = normTitle(x.title);
    return (a.length >= 8 && want.includes(a)) || (want.length >= 8 && a.includes(want));
  });
  if (c) return c;
  let best = null, bestN = 0;
  cards.forEach(x => {
    const a = normTitle(x.title);
    const lim = Math.min(a.length, want.length); let n = 0;
    while (n < lim && a[n] === want[n]) n++;
    if (n >= 12 && n > bestN) { best = x; bestN = n; }
  });
  return best;
}

function normalizeCard(j, pp) {
  return {
    title: String(j.title || pp.title).slice(0, 300), degraded: false,
    /* v1.5：OCR 来源标注——扫描件经 tesseract 提取的文本生成的证据卡，准确率略低，前端标注建议核对 */
    ocr: !!pp.ocr,
    research_question: String(j.research_question || ""), method: String(j.method || ""),
    key_findings: arrOfStr(j.key_findings).slice(0, 8), limitations: arrOfStr(j.limitations).slice(0, 8),
    evidence_sentence: String(j.evidence_sentence || ""), abstract: pp.abstract || "",
    type: pp.source_type, lang: pp.lang,
  };
}
function normalizeThemes(list, cards) {
  const themes = (list || []).filter(t => t && t.name).map(t => ({ name: String(t.name).slice(0, 60), raw: arrOfStr(t.papers), summary: String(t.summary || "") }));
  const assigned = new Set(); const out = [];
  themes.forEach(t => {
    const ps = [];
    t.raw.forEach(pt => { const c = matchCard(cards, pt); if (c && !assigned.has(c.title)) { assigned.add(c.title); ps.push(c.title); } });
    if (ps.length) out.push({ name: t.name, papers: ps, summary: t.summary });
  });
  /* 未归入任何主题的文献并入最大主题，保证全覆盖 */
  cards.forEach(c => {
    if (!assigned.has(c.title)) {
      out.sort((a, b) => b.papers.length - a.papers.length);
      if (out[0]) { out[0].papers.push(c.title); assigned.add(c.title); }
    }
  });
  return out.filter(t => t.papers.length);
}
function normalizeGaps(list, theme) {
  return (list || []).filter(g => g && g.title && g.conclusion).map(g => {
    /* 兼容字段名变体与对象条目，避免 evidence_titles 被静默置空导致整批候选被误杀 */
    const ev = strList(g.evidence_titles || g.evidence || g.supporting_titles || g.supported_by || g.sources);
    const ct = strList(g.contradiction_titles || g.contradictions || g.weak_titles);
    let judgment = String(g.judgment || "");
    const cob = String(g.contradiction_or_blank || "");
    if (!judgment) judgment = /矛盾/.test(cob) ? "矛盾" : /空白/.test(cob) ? "空白" : /薄弱/.test(cob) ? "薄弱" : (ev.length <= 1 ? "薄弱" : "空白");
    const good = ev.length, bad = ct.length;
    return {
      title: String(g.title).slice(0, 150), conclusion: String(g.conclusion).slice(0, 900),
      evidence_titles: ev.slice(0, 20), contradiction_titles: ct.slice(0, 20),
      judgment, judgment_note: String(g.judgment_note || cob || "").slice(0, 500),
      theme: String(theme || g.theme || ""), good, bad, weak: good <= 1 || judgment === "薄弱",
    };
  });
}
function normalizeTopics(list) {
  return (list || []).filter(t => t && t.name && t.rq).map(t => ({
    name: String(t.name).slice(0, 150), based_gap: String(t.based_gap || "").slice(0, 150),
    rq: String(t.rq).slice(0, 300), feasibility: String(t.feasibility || "").slice(0, 400),
    support: (t.support || []).filter(s => s && s.title).map(s => ({ title: String(s.title).slice(0, 300), evidence_sentence: String(s.evidence_sentence || "").slice(0, 400) })).slice(0, 10),
  }));
}

/* ================ 提示词构造（迁移自前端，输出语言随配置双重锚定） ================ */

function langLine(lang) { return lang === "英文" ? "Respond entirely in English." : "请全部使用中文输出。"; }

function extractMessages(pp, abs, pdfText, truncated, lang) {
  const sys = `你是学术文献分析助手。仅根据给定的文献信息输出一个 JSON 对象：不要输出任何解释性文字，不要使用 markdown 代码围栏。JSON 字段约定：{"title":"文献标题","research_question":"该文献的研究问题","method":"研究方法概述","key_findings":["关键发现1","关键发现2"],"limitations":["局限1","局限2"],"evidence_sentence":"一句最能代表该文献核心结论或其承认局限的原文依据"}。若给定信息不足以填写某字段，用空字符串或空数组，不得编造。${langLine(lang)}`;
  let user = `文献标题：${pp.title}\n`;
  if (abs) user += `摘要：${abs}\n`;
  if (pdfText) user += `正文节选（PDF 自动提取，可能含解析噪声，仅供参考${truncated ? "，原文较长，仅截取前 16000 字符" : ""}）：\n${pdfText}\n`;
  /* 双重锚定输出语言：system 与 user 各声明一次 */
  user += lang === "英文" ? "Respond entirely in English. Output JSON only." : "请全部使用中文输出 JSON。";
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}
function clusterMessages(cards, lang) {
  const sys = `你是文献主题聚类助手。将给定的全部文献划分为 3–6 个主题，输出 JSON（无围栏、无解释）：{"themes":[{"name":"主题名","papers":["文献标题，必须与输入完全一致"],"summary":"两句话主题小结"}]}。每篇文献必须且只能归入一个主题。${langLine(lang)}`;
  const user = "文献清单：\n" + cards.map((c, i) => `${i + 1}. 标题：${c.title}\n   研究问题：${c.research_question || "(未知)"}\n   方法：${c.method || "(未知)"}\n   关键发现：${(c.key_findings || []).join("；") || "(未知)"}`).join("\n") + (lang === "英文" ? "\nRespond entirely in English. Output JSON only." : "\n请全部使用中文输出 JSON。");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}
function gapMessages(theme, cards, lang) {
  const sys = `你是研究缺口分析师。仅依据给定主题内的文献证据卡推导该主题下的研究缺口，输出 JSON（无围栏、无解释）：{"gaps":[{"title":"缺口标题","conclusion":"缺口结论（说明依据哪些文献、为何构成缺口）","evidence_titles":["支撑该缺口的文献标题，必须与输入完全一致"],"contradiction_titles":["与该判断相矛盾或削弱其强度的文献标题，可为空数组"],"judgment":"矛盾|空白|薄弱 三选一","judgment_note":"判定说明"}]}。不得虚构不存在的文献；没有把握的缺口不要输出；输出 1–3 条。${langLine(lang)}`;
  const user = `主题：${theme.name}\n主题小结：${theme.summary || ""}\n\n该主题文献证据卡：\n` + cards.map(c => `【${c.title}】\n研究问题：${c.research_question || "(未知)"}\n方法：${c.method || "(未知)"}\n关键发现：${(c.key_findings || []).join("；")}\n局限：${(c.limitations || []).join("；")}\n依据句：${c.evidence_sentence || ""}`).join("\n\n") + (lang === "英文" ? "\nRespond entirely in English. Output JSON only." : "\n请全部使用中文输出 JSON。");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}
function synthMessages(allGaps, lang) {
  const sys = `你是研究缺口综合分析师。将下列各主题的研究缺口做跨主题去重、合并与排序：支持文献多、矛盾少者靠前，弱证据靠后。输出 JSON（无围栏、无解释）：{"gaps":[{"title":"缺口标题","conclusion":"缺口结论","evidence_titles":["支撑文献标题"],"contradiction_titles":["矛盾文献标题，可为空数组"],"judgment":"矛盾|空白|薄弱 三选一","judgment_note":"判定说明","theme":"来源主题或综合"}]}。硬性要求：每条 gap 都必须携带 evidence_titles 字段（1–5 条），且必须从下方各候选缺口给出的「支持文献」标题中原样复制（合并多条缺口时取并集）；不得省略该字段、不得留空、不得改用其他字段名、不得改写标题。不得虚构文献。${langLine(lang)}`;
  const user = "各主题缺口列表（每条的「支持文献」即 evidence_titles 的唯一合法取值来源）：\n" + allGaps.map((g, i) => `${i + 1}. 标题：${g.title}\n   结论：${g.conclusion}\n   支持文献（evidence_titles 必须原样从中选取）：${(g.evidence_titles || []).join("；") || "(无)"}\n   矛盾文献：${(g.contradiction_titles || []).join("；") || "(无)"}\n   判定：${g.judgment}`).join("\n\n") + (lang === "英文" ? "\nRespond entirely in English. Output JSON only." : "\n请全部使用中文输出 JSON。");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}
function topicsMessages(gaps, cards, lang) {
  const sys = `你是选题顾问。基于给定的研究缺口列表推导 3–5 个候选选题，输出 JSON（无围栏、无解释）：{"topics":[{"name":"选题名","based_gap":"基于的缺口标题","rq":"初步研究问题（一句话）","feasibility":"可行性简评（数据可得性/方法/周期）","support":[{"title":"支撑文献标题","evidence_sentence":"该文献中的依据句"}]}]}。support 必须来自给定文献；每条选题至少 1 条支撑。${langLine(lang)}`;
  const user = "研究缺口列表：\n" + gaps.map((g, i) => `${i + 1}. ${g.title}\n   结论：${g.conclusion}\n   支持文献：${(g.evidence_titles || []).join("；")}`).join("\n\n") + "\n\n文献证据卡简表：\n" + cards.map(c => `【${c.title}】依据句：${c.evidence_sentence || "(无)"}；局限：${(c.limitations || []).join("；") || "(无)"}`).join("\n") + (lang === "英文" ? "\nRespond entirely in English. Output JSON only." : "\n请全部使用中文输出 JSON。");
  return [{ role: "system", content: sys }, { role: "user", content: user }];
}

module.exports = { router };
