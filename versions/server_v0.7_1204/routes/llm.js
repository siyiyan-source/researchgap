/* routes/llm.js —— LLM 调用核心（自 07-MVP.html 忠实迁移）+ mock 剧本隔离 + LLM 代理端点
 * 包含：LLMError 错误分类 / 稳健 JSON 提取 / callLLM / callJSON（重试≤2）/ token 记账与熔断 /
 * token 预估公式 / Key 格式校验 / 接口地址归一；MOCK=1 时管线与代理走内置剧本（同样校验 Key）。 */
const express = require("express");
const { q } = require("../db");
const { requireAuth } = require("./auth");

/* ---- LLM 错误分类（与前端语义一致）----
 * network 网络错误；auth 鉴权；notfound 地址错误；http 可重试的 HTTP 错误；
 * reject 不可重试的 HTTP 错误；timeout 超时；parse 响应解析失败；
 * breaker 熔断；abort 用户终止；config 配置缺失 */
class LLMError extends Error {
  constructor(kind, msg) { super(msg); this.kind = kind; }
}

/* 稳健 JSON 提取（迁移自前端 extractJSON）：剔除 ```json 围栏 → 直接解析 → 括号平衡兜底 */
function extractJSON(text) {
  if (typeof text !== "string") throw new LLMError("parse", "响应不是文本");
  let t = text.trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch (e) {}
  const s = t.search(/[{[]/);
  if (s < 0) throw new LLMError("parse", "响应中未找到 JSON 内容");
  const open = t[s], close = open === "{" ? "}" : "]";
  let depth = 0, inStr = false, escp = false, end = -1;
  for (let i = s; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (escp) escp = false; else if (c === "\\") escp = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) { depth--; if (!depth) { end = i + 1; break; } }
  }
  if (end < 0) throw new LLMError("parse", "JSON 结构不完整");
  try { return JSON.parse(t.slice(s, end)); } catch (e) { throw new LLMError("parse", "JSON 解析失败：" + e.message); }
}

/* 字符串列表归一（迁移自前端）：兼容数组元素为对象（取 title/name 字段）或混入空值 */
function arrOfStr(v) { return Array.isArray(v) ? v.map(x => String(x)).filter(Boolean) : []; }
function strList(v) {
  return Array.isArray(v) ? v.map(x => {
    if (x && typeof x === "object") return String(x.title || x.name || "").trim();
    return String(x).trim();
  }).filter(Boolean) : [];
}

/* 接口地址归一：去尾斜杠；若误填了完整端点则剥掉（迁移自前端 normalizeBase） */
function normalizeBase(b) {
  b = (b || "").trim().replace(/\/+$/, "");
  if (b.endsWith("/chat/completions")) b = b.slice(0, -"/chat/completions".length);
  return b;
}

/* Key 格式校验（mock 路径同样执行——绝不绕过）：非空、无空白字符、长度 ≥8 */
function validateKeyFormat(key) {
  const k = String(key || "");
  if (!k) return "API Key 为空：请先在「模型配置」中填写 Key";
  if (/\s/.test(k)) return "API Key 格式错误：Key 不能包含空白字符";
  if (k.length < 8) return "API Key 格式错误：Key 长度异常（不足 8 位），请检查是否复制完整";
  return null;
}

/* token 预估（迁移自前端 estTokens）：逐篇抽取为主 + 固定开销；熔断线 = 预估 ×1.5 */
function estTokens(n) { return n * 2500 + 8000; }

/* 每次调用的 token 记账 + 熔断检查（迁移自前端 recordUsage）：
 * 超过熔断线即抛 breaker，由管线统一暂停并落库。
 * o.task 为管线内存态视图 {usage, breakerLimit}；ad-hoc 调用（无熔断需求）可传 o.noBreaker */
function recordUsage(o, usage) {
  const task = o.task;
  if (!task || !usage) return;
  const p = +usage.prompt_tokens || 0, c = +usage.completion_tokens || 0, tot = +usage.total_tokens || (p + c);
  task.usage.calls++; task.usage.prompt += p; task.usage.completion += c; task.usage.total += tot;
  if (!o.noBreaker && task.usage.total > task.breakerLimit)
    throw new LLMError("breaker", "token 用量已达熔断线（已耗 " + task.usage.total + " / 上限 " + task.breakerLimit + "）");
}

/* mock 剧本（迁移自 07-MVP.html 第 10b 节，覆盖场景与前端完全一致）：
 * · 8 篇示例文献全部产出证据卡（成功路径）
 * · 第 3 篇连续 3 次返回非 JSON → 重试耗尽 → 降级题录卡
 * · 第 6 篇第 1 次返回非法 JSON、第 2 次成功 → 验证重试机制
 * · 聚类 3 主题 → 每主题缺口 → 跨主题综合（4 条，含 1 条矛盾、1 条弱证据）→ 3 个选题 */
const MOCK_ATT = {}; /* 模拟模式重试计数 */
const DEMO_PAPERS = ["The Role of Knowledge Graphs in Vocational Education Curricula", "基于知识图谱的课程知识点关联研究", "LLM-assisted Curriculum Design: A Systematic Review", "Large Language Models for Personalized Learning Paths", "职业教育数字化转型中的学习者画像研究", "Prompt Strategies for Educational Chatbots", "A Survey on Educational Data Mining in TVET", "学习分析与职业教育质量评价的融合路径"];
const MOCK_T1 = DEMO_PAPERS[0], MOCK_T2 = DEMO_PAPERS[1], MOCK_T3 = DEMO_PAPERS[2], MOCK_T4 = DEMO_PAPERS[3],
      MOCK_T5 = DEMO_PAPERS[4], MOCK_T6 = DEMO_PAPERS[5], MOCK_T7 = DEMO_PAPERS[6], MOCK_T8 = DEMO_PAPERS[7];
const MOCK_CARDS = {};
MOCK_CARDS[MOCK_T1] = { title: MOCK_T1, research_question: "知识图谱如何支持职业教育课程的组织与对齐？", method: "案例研究：在两所职业院校构建课程知识图谱并访谈 12 名教师", key_findings: ["课程知识点关联图谱可自动生成课程地图", "教师认为图谱有助于课程衔接", "研究未评估对学生学习效果的影响"], limitations: ["未测量学习成效", "样本仅两所院校"], evidence_sentence: "few studies evaluate learner outcomes in vocational settings.（第 4 节）" };
MOCK_CARDS[MOCK_T2] = { title: MOCK_T2, research_question: "如何用知识图谱刻画课程知识点的前置后继关系？", method: "算法研究：基于共现统计与规则抽取构建知识点关联网络", key_findings: ["知识点关联抽取 F1 达 0.82", "生成的关系网络可支撑课程资源推荐", "缺少教学场景中的效果验证"], limitations: ["缺乏对教学效果的实证检验", "构建语料规模有限"], evidence_sentence: "「…缺乏对教学效果的实证检验。」（结论段）" };
MOCK_CARDS[MOCK_T4] = { title: MOCK_T4, research_question: "LLM 生成的个性化学习路径效果如何？", method: "系统综述 + 原型系统描述", key_findings: ["多数现有研究缺乏受控实验", "路径生成在技术上可行", "报告的收益多为自评数据"], limitations: ["Most studies lack controlled experiments.（讨论节）", "各研究异质性高难以汇总"], evidence_sentence: "Most studies lack controlled experiments.（讨论节）" };
MOCK_CARDS[MOCK_T5] = { title: MOCK_T5, research_question: "数字化转型背景下如何构建职校学习者画像？", method: "问卷调查 + 平台日志分析（N=1,203）", key_findings: ["画像维度：基础/动机/行为三层", "画像尚未与教学干预联动", "数据孤岛问题突出"], limitations: ["缺少画像与教学干预联动的实证", "样本集中于单一区域"], evidence_sentence: "「…缺少画像与教学干预联动的实证。」（引言）" };
MOCK_CARDS[MOCK_T6] = { title: MOCK_T6, research_question: "提示词策略对教育问答机器人回答质量的影响？", method: "对照实验：4 种提示策略 × 2 学科，共 480 次问答", key_findings: ["结构化提示使答案正确率提升 18%", "职业教育场景几乎未被研究", "策略效果随学科波动"], limitations: ["Few works examine vocational contexts.（相关工作节）", "仅覆盖两个学科"], evidence_sentence: "Few works examine vocational contexts.（相关工作节）" };
MOCK_CARDS[MOCK_T7] = { title: MOCK_T7, research_question: "教育数据挖掘（EDM）在 TVET 的研究现状如何？", method: "文献计量 + 系统综述（n=87 篇）", key_findings: ["EDM 在 TVET 的覆盖远少于 K12 与高教", "预测辍学为主要应用", "方法以分类模型为主"], limitations: ["EDM in TVET is underexplored compared with K-12 and higher ed.（摘要）", "少见干预类研究"], evidence_sentence: "EDM in TVET is underexplored compared with K-12 and higher ed.（摘要）" };
MOCK_CARDS[MOCK_T8] = { title: MOCK_T8, research_question: "学习分析如何融入职业教育质量评价？", method: "政策文本分析 + 专家访谈（n=9）", key_findings: ["评价数据多来自期末静态数据", "学习分析可用于过程性评价", "落地部署案例缺失"], limitations: ["未报告实际部署与效果数据", "受访专家集中于华东地区"], evidence_sentence: "「…未报告实际部署与效果数据。」（方法节）" };
MOCK_CARDS[MOCK_T3] = { title: MOCK_T3, degraded: true, abstract: "本综述系统梳理了 2020–2024 年间 63 篇 LLM 辅助课程设计研究，报告收益显著，但自述未见受控实验支撑。", note: "抽取失败（模拟：连续 3 次返回非 JSON），降级为题录卡" };
const MOCK_CLUSTER = { themes: [
  { name: "知识图谱与课程设计", papers: [MOCK_T1, MOCK_T2], summary: "围绕知识图谱的课程组织与知识点关联构建，普遍止步于构建层面。" },
  { name: "LLM 与个性化学习", papers: [MOCK_T4, MOCK_T3, MOCK_T6], summary: "LLM 驱动的路径生成与提示词策略，效果验证以自评与综述为主。" },
  { name: "职业教育数字化评价", papers: [MOCK_T5, MOCK_T7, MOCK_T8], summary: "职教画像、质量评价与数据挖掘，方法应用与部署实证不足。" }] };
const MOCK_GAPS = {};
MOCK_GAPS["知识图谱与课程设计"] = [{ title: "知识图谱用于职业教育缺少学习效果实证", conclusion: "两篇文献均止步于图谱构建与关系抽取，未报告任何学习效果检验，构成效果验证空白。", evidence_titles: [MOCK_T1, MOCK_T2], contradiction_titles: [], judgment: "空白", judgment_note: "两篇文献各自独立承认缺少效果实证，交叉印证空白成立。" }];
MOCK_GAPS["LLM 与个性化学习"] = [{ title: "LLM 个性化学习路径缺乏受控实验验证", conclusion: "综述与实证类文献一致指出 controlled experiments 缺失，报告的收益多为自评数据。", evidence_titles: [MOCK_T3, MOCK_T4, MOCK_T6], contradiction_titles: [], judgment: "空白", judgment_note: "三篇文献自述证据单薄，无受控实验记录。" }];
MOCK_GAPS["职业教育数字化评价"] = [
  { title: "教育数据挖掘（EDM）在 TVET 领域覆盖稀疏", conclusion: "综述直接陈述覆盖稀疏，本批国内文献亦未采用 EDM 方法，构成方法空白。", evidence_titles: [MOCK_T5, MOCK_T7], contradiction_titles: [], judgment: "空白", judgment_note: "综述性陈述与方法空白双重证据。" },
  { title: "学习分析与质量评价缺少部署实证", conclusion: "融合路径研究未报告实际部署与效果数据，证据薄弱。", evidence_titles: [MOCK_T8], contradiction_titles: [], judgment: "薄弱", judgment_note: "仅单篇文献且未报告数据。" }];
const MOCK_SYNTH = [
  { title: "知识图谱用于职业教育缺少学习效果实证", conclusion: "多篇文章止步于图谱/画像构建，仅综述类文献涉及效果且自述无受控实验；学习效果验证在职业教育语境下构成空白。", evidence_titles: [MOCK_T1, MOCK_T2], contradiction_titles: [MOCK_T3], judgment: "矛盾", judgment_note: "矛盾点：LLM 综述声称收益显著但自述无受控实验支撑。", theme: "综合" },
  { title: "LLM 个性化学习路径缺乏受控实验验证", conclusion: "综述与实证类文献一致指出 controlled experiments 缺失，报告的收益多为自评数据。", evidence_titles: [MOCK_T3, MOCK_T4, MOCK_T6], contradiction_titles: [], judgment: "空白", judgment_note: "三篇文献自述证据单薄，无受控实验记录。", theme: "综合" },
  { title: "教育数据挖掘（EDM）在 TVET 领域覆盖稀疏", conclusion: "综述直接陈述覆盖稀疏，本批国内文献亦未采用 EDM 方法，构成方法空白。", evidence_titles: [MOCK_T5, MOCK_T7], contradiction_titles: [], judgment: "空白", judgment_note: "综述性陈述与方法空白双重证据。", theme: "综合" },
  { title: "提示词策略在职业教育场景覆盖薄弱", conclusion: "仅 1 篇文献直接研究提示词策略；语料中 LLM 综述间接覆盖相邻语境，与「完全未覆盖」相矛盾，判定为覆盖薄弱。", evidence_titles: [MOCK_T6], contradiction_titles: [MOCK_T4], judgment: "薄弱", judgment_note: "支持文献仅 1 篇且存在间接覆盖，证据薄弱，建议谨慎采用。", theme: "综合" }];
const MOCK_TOPICS = [
  { name: "知识图谱驱动的职教课程组织对学习效果的影响研究", based_gap: "知识图谱用于职业教育缺少学习效果实证", rq: "知识图谱驱动的课程组织能否显著提升职业院校学习者的目标达成度？", feasibility: "校本课程与成绩数据可得；需对照实验设计；周期约一学期。", support: [{ title: MOCK_T1, evidence_sentence: "few studies evaluate learner outcomes in vocational settings.（第 4 节）" }, { title: MOCK_T2, evidence_sentence: "「…缺乏对教学效果的实证检验。」（结论段）" }] },
  { name: "LLM 个性化学习路径在 TVET 中的受控实验评估", based_gap: "LLM 个性化学习路径缺乏受控实验验证", rq: "与传统路径相比，LLM 生成的个性化学习路径对技能达标率的影响有多大？", feasibility: "可复用开源 LLM 与现有平台；实验设计是主要工作量；伦理审查需预留时间。", support: [{ title: MOCK_T3, evidence_sentence: "本综述自述未见受控实验支撑（题录卡摘要）" }, { title: MOCK_T4, evidence_sentence: "Most studies lack controlled experiments.（讨论节）" }] },
  { name: "教育数据挖掘方法在职业教育质量评价中的适用性", based_gap: "教育数据挖掘（EDM）在 TVET 领域覆盖稀疏", rq: "EDM 方法在 TVET 质量评价中的适配性与局限是什么？", feasibility: "文献综述+小规模数据验证可行；数据获取依赖合作院校。", support: [{ title: MOCK_T5, evidence_sentence: "「…缺少画像与教学干预联动的实证。」（引言）" }, { title: MOCK_T7, evidence_sentence: "EDM in TVET is underexplored compared with K-12 and higher ed.（摘要）" }] }];
/* 未收录文献的模板响应：基于题录信息生成占位证据卡 */
function mockTemplateCard(title, abs) {
  return { title: title, research_question: (title.slice(0, 40)) + " 所研究的核心问题（模板输出：题录信息有限）",
    method: "（模板）题录信息不足以判定研究方法",
    key_findings: [abs ? abs.slice(0, 60) + "…" : "（无摘要，仅题录）"],
    limitations: ["（模板）该篇未提供足够信息用于可靠分析"],
    evidence_sentence: abs ? abs.slice(0, 80) : "（无摘要，仅题录）" };
}
/* 未收录文献的通用聚类：按顺序均分三组 */
function mockCluster(o) {
  const titles = (o.meta && o.meta.titles) || [];
  if (titles.includes(MOCK_T1)) return MOCK_CLUSTER;
  const k = Math.ceil(titles.length / 3) || 1;
  return { themes: [0, 1, 2].map(i => ({ name: "主题组 " + (i + 1), papers: titles.slice(i * k, (i + 1) * k), summary: "（模板聚类）按题录顺序均分。" })).filter(t => t.papers.length) };
}
function mockGapsTemplate(o) {
  const th = (o.meta && o.meta.theme) || "该主题";
  return [{ title: "主题内研究验证不足（模板缺口）", conclusion: "该主题内文献普遍缺少效果验证与部署实证（模板输出）。", evidence_titles: (o.meta && o.meta.titles) || [], contradiction_titles: [], judgment: "空白", judgment_note: "（模板）通用判定。", theme: th }];
}
function mockAsk(g, question) {
  const titles = (g.evidence_titles || []).map(t => "《" + t + "》").join("、");
  return (g.judgment_note || g.conclusion || "") + ((question && question.includes("为什么")) ? (" 该判定由 " + titles + " 的证据交叉支撑。") : "") + " 依据：" + titles + "。（模拟模式回答，限定于支撑文献范围）以上内容仅供研究参考，需人工核实。";
}
/* 模拟调用分发：按 label 返回剧本响应（含统一 usage 记账），与前端 mockCall 行为一致 */
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
async function mockCall(o) {
  await sleep(300);
  const u = (p, c) => ({ prompt_tokens: p, completion_tokens: c, total_tokens: p + c });
  const label = o.label;
  if (label === "probe") return { content: "OK", usage: u(12, 1), models: ["gpt-4o", "gpt-4o-mini", "deepseek-chat", "qwen-max", "moonshot-v1-128k"] };
  if (label === "ask") return { content: mockAsk((o.meta && o.meta.gapObj) || {}, (o.messages[1] || {}).content || ""), usage: u(600, 220) };
  if (label === "generic") return { content: "OK（模拟模式：未发出真实网络请求）", usage: u(20, 5) };
  if (label === "extract") {
    const t = (o.meta && o.meta.title) || "";
    const k = "ex:" + t; MOCK_ATT[k] = (MOCK_ATT[k] || 0) + 1;
    /* 降级场景：第 3 篇每次都返回非 JSON，重试耗尽后降级题录卡 */
    if (t === MOCK_T3) return { content: "抱歉，我暂时无法按要求输出结果。", usage: u(860, 24) };
    /* 重试场景：第 6 篇第 1 次返回非法 JSON，第 2 次成功 */
    if (t === MOCK_T6 && MOCK_ATT[k] < 2) return { content: '```json\n{"title": 缺少引号的非法 JSON}\n```', usage: u(880, 30) };
    if (MOCK_CARDS[t]) return { content: JSON.stringify(MOCK_CARDS[t]), usage: u(850, 420) };
    return { content: JSON.stringify(mockTemplateCard(t, (o.meta && o.meta.abstract) || "")), usage: u(700, 320) };
  }
  if (label === "cluster") return { content: JSON.stringify(mockCluster(o)), usage: u(2600, 380) };
  if (label === "gap") {
    const th = (o.meta && o.meta.theme) || "";
    if (MOCK_GAPS[th]) return { content: JSON.stringify({ gaps: MOCK_GAPS[th] }), usage: u(1500, 520) };
    return { content: JSON.stringify({ gaps: mockGapsTemplate(o) }), usage: u(1300, 420) };
  }
  if (label === "synth") {
    const all = (o.meta && o.meta.gaps) || [];
    /* 仅当主题名与剧本一致（即 8 篇示例文献）时返回剧本综合结果 */
    if (all.some(g => g.title === "知识图谱用于职业教育缺少学习效果实证")) return { content: JSON.stringify({ gaps: MOCK_SYNTH }), usage: u(2100, 700) };
    return { content: JSON.stringify({ gaps: all }), usage: u(1400, 420) };
  }
  if (label === "topics") {
    const gaps = (o.meta && o.meta.gaps) || [];
    /* 剧本判定改用 some（综合排序会把 G2 排到首位），与前端一致 */
    if (gaps.some(g => g.title === "知识图谱用于职业教育缺少学习效果实证")) return { content: JSON.stringify({ topics: MOCK_TOPICS }), usage: u(2400, 760) };
    return { content: JSON.stringify({ topics: gaps.slice(0, 2).map((g, i) => ({ name: "针对「" + g.title.slice(0, 18) + "…」的验证研究（模板选题）", based_gap: g.title, rq: "（模板 RQ）如何对上述缺口开展可复现的验证研究？", feasibility: "（模板）数据与方法需进一步评估。", support: (g.evidence_titles || []).slice(0, 2).map(t => ({ title: t, evidence_sentence: "（模板）见该篇证据卡依据句。" })) })) }), usage: u(1800, 600) };
  }
  return { content: "{}", usage: u(10, 1) };
}

const isMock = () => process.env.MOCK === "1";

/* 单次 chat/completions 调用（非流式，服务端直调，无浏览器 CORS 限制）。
 * 返回 {content, usage, raw, models?}；每次响应记账并做熔断检查。
 * o.task：管线内存态 {usage, breakerLimit}；o.isStopped()：返回 true 时立即终止（abort）。
 * 默认接口 DeepSeek（任务书要求：默认 deepseek），默认模型 deepseek-chat。 */
async function callLLM(o) {
  if (isMock()) { const r = await mockCall(o); recordUsage(o, r.usage); return r; }
  const base = o.base, key = o.key || "", model = o.model || "deepseek-chat";
  if (!base) throw new LLMError("config", "未配置接口地址");
  if (o.isStopped && o.isStopped()) throw new LLMError("abort", "任务已终止");
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), o.timeout || 120000);
  let resp;
  try {
    resp = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
      body: JSON.stringify({ model, messages: o.messages, temperature: o.temperature == null ? 0.4 : o.temperature, stream: false, ...(o.maxTokens ? { max_tokens: o.maxTokens } : {}) }),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(to);
    if (ctrl.signal.aborted) throw new LLMError("timeout", "请求超时（无响应 " + Math.round((o.timeout || 120000) / 1000) + " 秒）");
    throw new LLMError("network", "网络错误：服务端无法连接该接口，请检查接口地址或稍后重试");
  }
  clearTimeout(to);
  if (!resp.ok) {
    let body = ""; try { body = (await resp.text()).slice(0, 300); } catch (e) {}
    if (resp.status === 401 || resp.status === 403) throw new LLMError("auth", "鉴权失败（HTTP " + resp.status + "）：Key 无效或无权限，请回配置页检查");
    if (resp.status === 404) throw new LLMError("notfound", "地址错误（HTTP 404）：未找到 chat/completions 端点，请检查接口地址是否以 /v1 结尾");
    if (resp.status === 429 || resp.status >= 500) throw new LLMError("http", "接口返回 HTTP " + resp.status + "：" + body);
    throw new LLMError("reject", "接口返回 HTTP " + resp.status + "：" + body);
  }
  let data; try { data = await resp.json(); } catch (e) { throw new LLMError("parse", "响应不是合法 JSON"); }
  const content = data.choices && data.choices[0] && data.choices[0].message ? (data.choices[0].message.content || "") : "";
  const usage = data.usage || {};
  recordUsage(o, usage);
  return { content, usage, raw: data };
}

/* 要求 JSON 响应的调用（迁移自前端 callJSON）：稳健解析 + 失败重试（≤2 次重试，共 ≤3 次）；
 * 网络错误/超时/5xx/解析失败可重试（600ms×(n+1) 退避）；鉴权、地址错误、其他 4xx、熔断、终止不重试 */
const RETRYABLE = new Set(["parse", "network", "timeout", "http"]);
async function callJSON(o, validate) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (o.isStopped && o.isStopped()) throw new LLMError("abort", "任务已终止");
    try {
      const r = await callLLM(o);
      const j = extractJSON(r.content);
      if (validate && !validate(j)) throw new LLMError("parse", "响应结构不符合约定");
      return j;
    } catch (e) {
      if (e.kind === "breaker" || e.kind === "abort" || e.kind === "auth" || e.kind === "notfound" || e.kind === "reject" || e.kind === "config") throw e;
      lastErr = e;
      if (attempt < 2 && RETRYABLE.has(e.kind)) { await sleep(600 * (attempt + 1)); continue; }
      throw e;
    }
  }
  throw lastErr || new LLMError("parse", "调用失败");
}

/* ================ LLM 代理端点 ================ */
/* POST /api/llm —— 服务端直调用户配置的接口（默认 DeepSeek），前端不再直接持有 Key。
 * body: {messages, base?, model?, max_tokens?, temperature?, task_id?, label?, meta?}
 * Key 取自服务端加密托管的 api_keys（明文不回传、不落日志）；task_id 提供时 token 记账聚合到该任务 usage。
 * mock 模式走内置剧本，且 Key 格式校验照样执行——绝不绕过。 */
const router = express.Router();
router.use(requireAuth);
router.post("/", async (req, res, next) => {
  try {
    const row = await q("SELECT key_enc, iv, tag, config FROM api_keys WHERE user_id = $1", [req.user.id]);
    const plain = row.rows.length ? decryptForProxy(row.rows[0]) : "";
    const fmtErr = validateKeyFormat(plain);
    if (fmtErr) return res.status(400).json({ error: fmtErr });
    const cfg = (row.rows[0] && row.rows[0].config) || {};
    const base = normalizeBase(req.body.base || cfg.base || "https://api.deepseek.com/v1");
    const model = String(req.body.model || cfg.model || "deepseek-chat").trim();
    const messages = req.body.messages;
    if (!Array.isArray(messages) || !messages.length || !messages.every(m => m && typeof m.content === "string" && (m.role === "system" || m.role === "user" || m.role === "assistant")))
      return res.status(400).json({ error: "messages 必须为非空的 role/content 数组" });

    /* 可选任务记账：校验任务归属后聚合 usage（ad-hoc 调用不触发熔断，仅累计） */
    let taskView = { usage: { calls: 0, prompt: 0, completion: 0, total: 0 }, breakerLimit: Infinity };
    let usage0 = null;
    if (req.body.task_id) {
      const tr = await q(
        `SELECT t.id, t.progress_json FROM tasks t JOIN projects pr ON pr.id = t.project_id
          WHERE t.id = $1 AND pr.user_id = $2`, [req.body.task_id, req.user.id]);
      if (!tr.rows.length) return res.status(404).json({ error: "任务不存在" });
      const prog = tr.rows[0].progress_json || {};
      usage0 = prog.usage;
      if (usage0) taskView = { usage: usage0, breakerLimit: Infinity };
    }
    try {
      const r = await callLLM({
        label: req.body.label || "generic", meta: req.body.meta || {},
        base, key: plain, model,
        messages, maxTokens: req.body.max_tokens, temperature: req.body.temperature,
        task: taskView, noBreaker: true,
      });
      /* 记账聚合到任务：立即落库 */
      if (usage0) {
        const tr = await q(`SELECT t.progress_json FROM tasks t WHERE t.id = $1`, [req.body.task_id]);
        if (tr.rows.length) {
          const prog = tr.rows[0].progress_json || {};
          prog.usage = usage0;
          await q(`UPDATE tasks SET progress_json = $1 WHERE id = $2`, [JSON.stringify(prog), req.body.task_id]);
        }
      }
      res.json({ content: r.content, usage: r.usage, mock: isMock() });
    } catch (e) {
      res.status(502).json({ error: e.message, kind: e.kind });
    }
  } catch (e) { next(e); }
});
/* 代理内部解密（与 keys.js 的 decryptStored 同一实现，避免循环依赖在此内联一份） */
function decryptForProxy(row) {
  try {
    const crypto = require("crypto");
    if (!process.env.MASTER_KEY) return "";
    const key = crypto.createHash("sha256").update(process.env.MASTER_KEY, "utf8").digest();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(row.iv, "base64"));
    decipher.setAuthTag(Buffer.from(row.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(row.key_enc, "base64")), decipher.final()]).toString("utf8");
  } catch (e) { return ""; }
}

module.exports = { LLMError, extractJSON, arrOfStr, strList, normalizeBase, validateKeyFormat, estTokens, callLLM, callJSON, isMock, sleep, router };
