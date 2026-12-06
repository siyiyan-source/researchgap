# ResearchGap v2 服务端 API 契约（server/API.md）

> 版本 v1.5（2026-12-06）。v1.5：扫描件 OCR 兜底——文字层不足（<50 有效字符）自动对前两页做 tesseract.js OCR（chi_sim+eng，并发 1/单篇 60s 超时）；成功则正常进管线，papers.ocr=true 与证据卡标注「OCR 提取（准确率略低，建议核对）」；OCR 仍不足走既有降级路径。新增依赖 tesseract.js + @napi-rs/canvas（Node 端渲染必需，预编译二进制）。v1.4：重试解析 422 消息分级 + reparse_fails + 上传响应 has_text。v1.3：评审账号免费次数机制。v1.2：文件名乱码修复。v1.1：降级篇「重试解析」。v1.0：ckptGate 已确认检查。v0.2–v0.9 历史变更见快照链与记录。前端以本文档为唯一对接依据。
> Base URL：`https://<render-service>.onrender.com`；本地 `http://localhost:3000`。
> 除 `/api/health` 外，所有接口需带请求头 `Authorization: Bearer <token>`（登录获得）。

## 通用约定

- 响应均为 JSON；错误统一 `{ "error": "中文原因" }`。
- 常见错误码：400 参数/校验不通过；401 未登录/会话过期；404 资源不存在或无权访问（归属校验不区分两者）；409 状态冲突；429 限流（全局 120 次/分钟/IP，认证接口 15 次/分钟/IP）；500 服务内部错误；502 上游（LLM/DOI 源）失败。
- 归属校验：projects/papers/tasks/keys 全部经 `user_id` 联查，只能操作自己的数据。

---

## 1. 认证（/api/auth）

### POST /api/auth/register
请求 `{ "email": "a@b.com", "password": "至少8位", "review_code"?: "评审注册码（选填）" }`
响应 201 `{ "user": {"id","email","is_review","locked","free_quota"}, "token", "expires_at" }`
错误：400 邮箱无效/密码不足 8 位/**注册码无效**（REVIEW_CODES 已配置而提供的码不匹配）；409 邮箱已注册。
- review_code 规则（v1.3）：匹配 REVIEW_CODES（环境变量，逗号分隔）之一 → `is_review=true, free_quota=REVIEW_QUOTA（默认 3）`；
  REVIEW_CODES 未配置 → 机制关闭，注册码被忽略按普通注册；已配置而码不匹配 → 400（不静默）。

### POST /api/auth/login
请求 `{ "email", "password" }` → 响应 `{ "user": {"id","email","is_review","locked","free_quota"}, "token", "expires_at" }`（会话 7 天有效）
错误：401 邮箱或密码错误（不区分二者，防枚举）。

### POST /api/auth/logout
删除当前会话 → `{ "ok": true }`

### GET /api/auth/me
`{ "user": {"id","email","is_review","locked","free_quota"} }`（前端恢复登录态 + 顶栏额度提示条用）

---

## 2. API Key 托管（/api/keys）

Key 以 AES-256-GCM 加密存 `api_keys(key_enc/iv/tag)`，主密钥为环境变量 `MASTER_KEY`（SHA-256 派生 32 字节）。**任何接口不回传明文**。同时托管非密钥配置（base/model/lang）于 `api_keys.config`。

### PUT /api/keys —— 保存/更换
请求 `{ "key": "sk-...", "base": "https://api.deepseek.com/v1", "model": "deepseek-chat", "lang": "中文" }`
响应 `{ "ok": true, "masked": "sk-1****abcd", "config": {...} }`
错误：400 Key 为空/含空白/长度 <8（mock 模式同样校验，绝不绕过）；500 服务端未配置 MASTER_KEY。

### GET /api/keys —— 查看（掩码）
响应 `{ "has_key": true, "masked": "sk-1****abcd", "key_broken": false, "config": {"base","model","lang"} }`
（key_broken=true 表示解密失败，如 MASTER_KEY 已更换，需重新填写保存）

### DELETE /api/keys
`{ "ok": true }`

### POST /api/keys/test —— 测试连接
请求 `{ "base": "...", "model": "..." }`（可省略，用已存配置）
成功响应 `{ "ok": true, "base", "model", "models": ["deepseek-chat", ...] }`（models 拉取失败时为空数组，不影响结论）
失败响应 `{ "ok": false, "kind": "auth|notfound|limit|network|timeout|parse|config|reject", "error": "具体原因" }`
说明：服务端发 1 token 探测请求，10 秒上限；错误分类与前端一致（401/403 鉴权失败、404 地址错误、429 限流、超时、网络错误）。mock 模式返回剧本成功 + 模型列表。

---

## 3. LLM 代理（/api/llm）

### POST /api/llm —— 服务端直调用户配置的接口（默认 DeepSeek）
请求 `{ "messages": [{"role":"system","content":"..."},{"role":"user","content":"..."}], "base"?, "model"?, "max_tokens"?, "temperature"?, "task_id"?, "label"?, "meta"? }`
- Key 由服务端解密注入，前端不再持有/回传 Key；
- `task_id` 提供时（须归属当前用户）token usage 聚合到该任务 progress_json.usage（ad-hoc 调用不触发熔断，仅累计）；
- 响应 `{ "content": "...", "usage": {"prompt_tokens","completion_tokens","total_tokens","calls"未计}, "mock": false }`；
- 错误：400 Key 未保存/格式错误、messages 非法；404 task_id 无归属；502 上游调用失败（`{error, kind}`，kind 同前端 LLMError 分类）。
- mock 模式走内置剧本（不发网络请求），Key 校验照常执行。

---

## 4. 项目（/api/projects）

### POST /api/projects
请求 `{ "name": "课题名" }` → 201 `{ "id", "name", "created_at" }`；400 名称空；409 同名。

### GET /api/projects
响应 `[{ "id","name","created_at","paper_count","last_task_status","last_task_id" }]`（不含软删除）

### GET /api/projects/:id
响应 `{ "id","name","created_at", "papers": [{ "id","title","source_type","lang","size","status","abstract","has_text","reparse_fails","ocr" }], "task": {"id","status","stage","started_at","finished_at"} | null }`
（`has_text` 表示 PDF 正文文本是否暂存可用；`status`：已接收/已解析/已降级/抽取中/已抽取；`reparse_fails`：重试解析失败次数，≥2=永久性扫描件判定，前端禁用重试按钮；`ocr`=true 表示文本来自扫描件 OCR 兜底，准确率略低）

### DELETE /api/projects/:id —— 软删除
`{ "ok": true, "note": "已软删除；30 天后彻底删除…" }`（PRD §7 级联规则；30 天硬删由后续定时任务实现）

---

## 5. 文献（三种入口，挂于项目下）

### POST /api/projects/:id/papers/import —— 题录/摘要批量导入
请求 `{ "type": "doi"|"bibtex"|"abstract", "content": "文本" }`
- `doi`：每行一个 DOI（正则 `10.\d{4,9}/\S+` 提取），暂存占位题录「DOI 题录：…」；前端可用 §6 lookup 补全后经 POST /papers 重建真实题录；
- `bibtex`：`@type{...}` 条目字段级解析（title/year/abstract 等）；
- `abstract`：空行分块，首行标题，其余摘要；单条摘要 ≤5000 字符。
响应 `{ "added": [...], "added_count", "invalid_count", "dup_count", "skipped_count", "note" }`
错误：400 内容空 / 超过 100 条单次上限。50 篇上限超出部分计入 skipped。

### POST /api/projects/:id/papers/pdf —— PDF 上传（multipart 字段名 `file`，单篇）
- 校验：`.pdf` 扩展名 + `%PDF-` 魔数 + ≤50MB + 单项目 ≤50 篇；
- 服务端 pdfjs-dist 旧版构建解析**全文档（无页数上限）**，纯文本暂存 `papers.file_ref`；上传缓冲解析后立即丢弃（内存存储，不落盘）；
- 解析失败/加密/扫描件/超时（45 秒）：**不拒收**，该篇以「已降级」入库按题录参与分析；
- 响应 201 `{ "id","title","source_type","lang","size","status","degraded","note" }`；
- 错误：400 非 PDF/魔数不符/超限；409 标题重复。

### POST /api/projects/:id/papers —— 单篇补建（lookup 补全元数据后用）
请求 `{ "title", "source_type"?, "abstract"?, "size"? }` → 201 文献对象；400/409 同上。

### GET /api/projects/:id/papers
响应文献数组（同项目详情内 papers 字段）。

### DELETE /api/projects/:id/papers/:paperId
`{ "ok": true }`

### POST /api/projects/:id/papers/:paperId/reparse —— 降级篇重试解析（v1.1）
- 前置：归属校验；仅 `source_type="PDF 全文"` 的降级篇可用。
- 解析失败的 PDF 原文以 `pdfraw:` 前缀留存于 file_ref（上传时即留存）；任务进入终态时随全部 file_ref 统一清理（隐私策略）。
- v1.5：重解析走统一提取入口（文字层解析 → OCR 兜底前两页）——此前因超时/服务波动失败的篇可能经 OCR 成功；OCR 成功时返回 `ocr:true` 并按「OCR 提取」标注。
- 响应：
  - 200 `{ "id","title","status":"已解析","note":"重新解析成功：已完成的分析不追溯，该篇将参与下一次分析" }`（file_ref 换为提取文本、abstract=提取文本截断 ≤5000 字符入库）；
  - 410 `{ "error": "原文件已按隐私策略清理，请删除该篇后重新上传" }`（任务终态已清理）；
  - 422 消息两级（v1.4）：首次失败 `{ "error": "解析服务暂时失败，可重试", "permanent": false }`（瞬态：超时/服务波动）；**同一篇第二次仍失败** → `{ "error": "该文献为扫描件（无文字层），重试无法提取文本，建议手动粘贴摘要", "permanent": true }`（papers.reparse_fails≥2 持久标记，前端禁用该篇重试按钮——真扫描件重试永远失败，避免无限重试）；
  - 400 非 PDF 全文类；409 已解析成功/已持有解析文本。
- 与既有解析共用魔数校验/45s 超时/降级路径；已完成任务不追溯（帮助提示：重解析成功的篇自然参与下一次分析）。

---

## 6. DOI 双源查询

### GET /api/lookup?doi=10.xxxx/xxxx
依次 **Semantic Scholar → OpenAlex**，返回 `{ "source": "semantic_scholar"|"openalex", "title", "authors": [..], "year", "abstract" }`（OpenAlex 倒排索引摘要已重组）。
错误：400 无法识别 DOI；502 双源均失败（明确列出两源原因，提示手动粘贴摘要兜底）。

---

## 7. 分析任务（核心：断点续跑）

### POST /api/tasks/start —— 启动分析
请求 `{ "project_id", "base"?, "model"?, "lang"?: "中文"|"英文", "step_mode"?: false }`
- `step_mode` 归一规则（v0.3）：`true` / `1` / `"step"` = 逐步确认模式（两个确认点暂停等待 POST /confirm）；`false` / `"auto"` / 省略 = 自动模式（确认点自动通过，任务一路跑完）；
- base/model/lang 省略时取 api_keys.config，再省略取默认 DeepSeek。
校验顺序（v1.3）：项目归属 → **locked 账号 403**（评审额度用尽，优先于一切 Key 路径）→ 无活跃任务（409）→ 已有文献（400）→ Key 检查：
- **评审账号（is_review）**：用平台 Key（环境变量 PLATFORM_KEY）跑，不要求 BYOK；PLATFORM_KEY 未配置 → **500** {"error":"平台 Key 未配置，请联系提供者"}（不静默）；
- **普通账号**：BYOK Key 已保存且可解密、格式正确（400；mock 同样校验，绝不绕过）。
响应 201 `{ "task_id", "status": "queued", "estimate", "breaker_limit", "papers", "mock", "free_quota", "locked" }`
- `estimate = 文献数×2500+8000`；`breaker_limit = estimate×1.5`（熔断线）；
- `free_quota/locked`：评审账号扣减后的余量与锁定态（普通账号为 null/false）——**启动成功即扣 1 次，扣至 ≤0 置 locked=true**；
- 服务端异步执行四段管线，HTTP 立即返回；浏览器关闭任务照跑，任一阶段/逐篇完成即落库。
- 管线 Key 选择：is_review 任务全程用 PLATFORM_KEY；普通任务全程用 BYOK 解密 Key（两者不互通，见附录 B-9）。

### GET /api/tasks/:id/status —— 进度轮询（建议 ≤5 秒间隔，NF2）
响应 `{ "task_id","project_id","status","stage","error","started_at","finished_at",
  "progress": { "papers": {"<paperId>":{"status","note","degraded"}},
    "usage": {"calls","prompt","completion","total"}, "estimate", "breaker_limit",
    "breaker_info": {"used","limit","estimate"}|null,
    "step_mode", "stage_done": {"extract","cluster","gap","topic"}, "c1","c2",
    "themes": [..]|null, "stats": {"done","degraded","waiting"},
    "gaps_summary": [{"title","good","bad","weak"}], "topics_count", "filtered_gaps" } }`
`status` 取值：`queued / parsing / clustering / gaps / topics / done / failed / paused_ck / paused_breaker`
（paused_ck=逐步确认模式等待确认；paused_breaker=token 熔断等待用户决定）

### GET /api/tasks/:id/result —— 分析结果
响应 `{ "task_id","status","cards":[..],"themes":[..],"gaps":[..],"topics":[..],
  "filtered_gaps","filtered_gap_titles","usage","model","base","lang","estimate","partial","finished_at" }`
- `partial=true`：任务提前终止（熔断终止/失败），仅保留部分产出；
- 错误：409 尚未产出结果（附当前 status）；404 任务不存在。

### POST /api/tasks/:id/confirm —— 确认点继续（逐步确认模式）
仅在 `status=paused_ck` 可用（否则 409，附当前 status）。响应分级（v0.7）：
- `{ "ok": true }` —— 闸门已注册，已唤醒管线（正常路径）；
- `{ "ok": true, "note": "确认点已处理（幂等）" }` —— 同一确认点重复调用（双击），无副作用；
- 409 `{ "error": "确认点闸门未就绪，请稍后重试" }` —— 闸门处于注册/清理瞬间（毫秒级），重试即可；
- `{ "ok": true, "recovered": true }` —— 服务重启后协程丢失，已重启管线（自动跳过已完成阶段）。
重复 confirm 对已推进的任务返回 409（status 已离开 paused_ck）；服务端另有 500ms 自愈轮询兜底任何丢失的唤醒。

### POST /api/tasks/:id/breaker —— 熔断处理
请求 `{ "action": "continue" | "abort" }`（仅 `status=paused_breaker` 可用，否则 409）
- `continue`：熔断线放宽一档（= 已耗 + 一个预估量），管线继续 → `{ "ok": true, "breaker_limit" }`；同时置 skipCkpt——恢复后余程确认点自动通过，不再回 paused_ck（v0.9/I26，附录 B-7）
- `abort`：任务终止，保留部分结果（有证据卡时 results.partial=true）→ `{ "ok": true, "status": "failed", "partial": true }`

### 任务状态与断点续跑说明
- 管线在服务端异步执行，所有中间状态实时写 `tasks.progress_json`；关闭浏览器不影响执行，重开页面从 status/result 接口恢复进度（F1）。
- 服务重启（Render 免费层会重启）：进行中任务标记 failed（可重新发起）；`paused_ck/paused_breaker` 保留，可通过 confirm / breaker-continue 重启管线（自动跳过已完成阶段与已完成篇目）。

---

## 8. 健康检查

### GET /api/health（不鉴权，Render 探针用）
`{ "ok": true, "mock": false }`

---

## 附录 A：管线迁移对照表（07-MVP.html → server/routes/tasks.js 等）

| 前端实现（07-MVP.html） | 服务端迁移 | 一致性说明 |
| --- | --- | --- |
| `callJSON`：3 次尝试、重试 ≤2、可重试类 parse/network/timeout/http、退避 600ms×(n+1)（L1200） | routes/llm.js `callJSON`（L222） | 逐行为迁移 |
| `extractJSON` 稳健解析：去围栏→直解析→括号平衡（L672） | routes/llm.js `extractJSON`（L17） | 逐行为迁移 |
| `LLMError` 十类错误分类（L668） | routes/llm.js `LLMError`（L12） | 分类一致；network 文案去掉浏览器 CORS 表述（服务端直调无 CORS） |
| `recordUsage` token 记账 + 熔断抛 breaker（L742） | routes/llm.js `recordUsage`（L69） | 一致 |
| `estTokens(n)=n*2500+8000`，熔断线 ×1.5（L1122、L1149） | routes/llm.js `estTokens` + tasks.js start | 一致 |
| `pool` 有限并发池，抽取并发 3、主题并发 2（L732） | tasks.js `pool`（L578） | 一致；去掉代际校验（服务端用 stops 集合 + running 单协程防重入） |
| `matchCard` 四级宽松匹配（L709） | tasks.js `matchCard`（L605） | 逐行为迁移（含 normTitle/strList/arrOfStr） |
| `normalizeCard/Themes/Gaps/Topics`（L1291-1325） | tasks.js（L628-677） | 逐行为迁移（含 evidence 别名兼容、未归组文献并入最大主题） |
| 无支撑过滤三层回救 recoverEvidence（L1498） | tasks.js stageGaps（L466） | 逐行为迁移（结论回补 → 来源候选继承 → 零支撑剔除并记录 filteredGaps/filteredGapTitles） |
| 弱证据降权排序（L1523） | tasks.js（L493） | 一致 |
| 四段提示词 extract/cluster/gap/synth/topics（L1256-1284） | tasks.js extractMessages/clusterMessages/gapMessages/synthMessages/topicsMessages（L683-711） | 文本逐字迁移；唯一差异：正文节选上限 4000→**16000 字符**且超长时标注「仅截取前 16000 字符」（任务书要求），输出语言双重锚定保留 |
| token 熔断暂停 → 用户继续/终止（breakerContinue/breakerAbort L1595） | POST /api/tasks/:id/breaker + handlePipelineError | continue=已耗+一个预估量放宽一档；abort=保留 partial 结果；差异：前端 status=aborted，服务端归一为 failed + error 文案区分（任务书状态枚举无 aborted） |
| 确认点 ckptGate 逐步/自动两模式（L1334） | tasks.js `ckptGate` + POST /confirm | 状态驱动暂停（paused_ck），前端轮询展示；恢复语义一致 |
| 单篇失败降级题录卡；无文本降级（stageExtract L1395） | tasks.js stageExtract | 一致；差异见附录 B-1 |
| reconcilePapers 终态对账（L1558） | tasks.js `reconcilePapers`（L532） | 一致 |
| mock 剧本 mockCall（L2036，8 篇示例文献、T3 降级、T6 重试） | routes/llm.js mockCall（L140） | 逐行为迁移；MOCK=1 环境变量开启；**mock 路径同样校验 Key**（前端 mock 只在测试连接时空 Key 拦截，服务端在任务启动/Key 保存/LLM 代理三处都强制校验） |
| PDF 解析 pdf.js 前 30 页、40000 字符存内存（L1224） | routes/projects.js `parsePdfBuffer` | 差异（任务书要求）：服务端**全文档无页数上限**；文本暂存 DB 供断点续跑；提示词截取 16000；扫描件判定（<50 有效字符）、加密判定、45 秒超时一致 |
| Key AES-GCM 加密（前端 WebCrypto + IndexedDB 主密钥） | routes/keys.js AES-256-GCM（Node crypto + MASTER_KEY 环境变量） | 机制对应：密文三段式 key_enc/iv/tag；任何接口不回传明文 |
| token 预估展示（renderSummary L1123） | start 响应中的 estimate/breaker_limit | 一致 |

## 附录 B：服务端与前端行为的差异点（有意为之，均有依据）

1. **上传时解析 PDF**：前端在「启动分析」后逐篇本地解析；服务端在**上传时**解析（multer 内存 buffer 必须当场消费）。上传即解析失败的篇以「已降级」入库，任务启动时直接生成降级题录卡——比前端更早可见失败篇，且整批不阻塞（F2 语义不变）。
2. **降级篇统一生成题录卡**：前端 MVP 中 ①段标降级的 PDF 篇不会进入 ②段（无卡、不参与分析）；服务端统一为其生成题录卡，保证「文献数 vs 证据卡数」可对账（D4-2 语义的彻底落实）。
3. **正文暂存 file_ref**：前端 PDF 文本仅驻留内存；服务端为支持「关浏览器任务照跑」必须持久化解析文本。处理规则：任务进入终态（done/failed）时**立即清空全部 file_ref**（数据库只保留题录与分析结果）；代价是任务运行/暂停期间文本暂存于库（见已知限制）。
4. **aborted 归并为 failed**：任务书状态枚举无 aborted；终止场景 = failed + error「任务已终止（用户操作），已保留部分结果」+ results.partial=true。
5. **默认接口/模型**：前端默认 gpt-4o-mini；服务端按任务书默认 DeepSeek（base=https://api.deepseek.com/v1，model=deepseek-chat），请求可覆盖。
6. **免费额度计次未实现**（P1-1/F10 本批不含）：start 入口已留接入点注释。
7. **熔断 continue 后不再重复暂停确认点**（v0.9/I26）：step 模式下若熔断打断在确认点之前的阶段（如抽取段），continue 恢复时置 `skipCkpt`，余程各确认点自动通过——恢复即视为用户已确认继续；否则任务会立即重回 paused_ck 等确认点①，与「continue 后跑完」的契约预期冲突。前端 MVP 在该场景会再次弹出确认点①，属有意偏差。
8. **BibTeX/DOI 解析位置**：与前端一致为本地字段级解析（不经外部 API）；DOI 元数据补全由前端主动调用 /api/lookup 后经 POST /papers 重建题录。
9. **扫描件 OCR 兜底（v1.5）权衡留痕**：①tesseract.js 中文（chi_sim+eng）准确率低于云 OCR——摘要/要点场景可接受，所有 OCR 卡与清单行均标注「准确率略低，建议核对」；②Render 免费层 0.1 CPU——OCR 全局限并发 1、单篇 60 秒超时（超时按降级题录处理，不阻塞其他篇）；③语言包首次经 CDN 加载约 15MB——首个扫描件额外 15–30 秒，之后进程内缓存；④仅 OCR 第 1–2 页（摘要通常在首页），控时控成本；⑤仅对文字层不足（<50 有效字符）的 PDF 触发，正常 PDF 零开销；⑥页面栅格化使用 @napi-rs/canvas 预编译二进制（Node 端 pdfjs 渲染必需 canvas 实现，Render 免编译可用）。
10. **评审账号（v1.3）边界**：①Key 路径不互通——review 任务全程用 PLATFORM_KEY，普通任务全程用 BYOK，互不混用；②locked 只在 start 拦截（403），已有暂停任务的 confirm/breaker-continue 恢复不扣额度、review 账号恢复仍走平台 Key（可恢复既有任务但无法发起新任务）；③锁定彻底——locked 后自填 BYOK Key 也不能启动（locked 优先于一切 Key 路径，按用户「彻底锁定」要求）；④额度只在启动成功时扣（管线失败/终止不扣不返还，鼓励重试）；⑤REVIEW_CODES 未配置时机制整体关闭，注册流程与普通账号完全一致。

## 附录 C：环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| DATABASE_URL | 是 | PostgreSQL 连接串（本地或 Neon）；含 neon/sslmode 自动启用 SSL |
| MASTER_KEY | 是 | API Key 加密主密钥（任意高熵随机串，服务端 SHA-256 派生 32 字节） |
| PLATFORM_KEY | 否 | 评审账号专用平台 Key（如 DeepSeek Key）——绝不入代码/仓库/任何接口回传；未配置时评审账号 start 返回 500、管线失败并明确报错 |
| REVIEW_CODES | 否 | 逗号分隔的评审注册码列表；未配置则评审机制关闭（review_code 被忽略按普通注册） |
| REVIEW_QUOTA | 否 | 评审账号免费次数（默认 3；启动成功扣 1，扣至 ≤0 锁定） |
| CORS_ORIGIN | 否 | 逗号分隔的允许来源，支持 `https://*.example.com` 通配；默认含 localhost 与 `https://*.github.io` |
| MOCK | 否 | `1` 时管线/代理走内置剧本（供 Test 自动化）；Key 校验不豁免 |
| PORT | 否 | 监听端口，Render 自动注入；默认 3000 |

## 附录 D：数据库表（启动时自动建表，全部幂等）

`users / sessions / projects / papers / tasks / results / api_keys`，字段定义见 server/db.js。
两处最小必要补充：`projects.deleted_at`（软删除，PRD §7）、`api_keys.config`（非密钥配置托管）。

### v0.2 全表列审计（routes/ 下全部 SQL 写入点 × 建表定义逐一对照）

| 表 | 列 | 写入点 | 审计结果 |
| --- | --- | --- | --- |
| users | email, password_hash | auth.js register INSERT | ✓ 定义齐全 |
| sessions | token, user_id, expires_at | auth.js createSession INSERT / logout DELETE | ✓ |
| projects | user_id, name；deleted_at | projects.js 新建 INSERT / 软删 UPDATE | ✓（deleted_at 定义在 CREATE 内；v0.2 起 ADD COLUMN IF NOT EXISTS 兜底旧库） |
| papers | project_id, title, source_type, lang, size, status, abstract；file_ref | projects.js 题录导入 INSERT / PDF 上传 INSERT / 单篇补建 INSERT；tasks.js start 重置 UPDATE / syncPaper UPDATE / saveTask 终态清 file_ref | ✓（file_ref 同上兜底） |
| tasks | project_id, status, stage, progress_json, started_at；error；finished_at | tasks.js start INSERT；**tasks.js saveTask UPDATE（写 error 列）**；index.js 启动清扫 UPDATE status/finished_at/progress_json | **✗→✓ v0.2 修复：error 列原 CREATE 缺失，saveTask 一写即报 `column "error" of relation "tasks" does not exist`，管线异常被兜底 catch 吞掉 → 任务永久 queued；现已补 `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS error TEXT`** |
| results | task_id, data | tasks.js writeResults INSERT … ON CONFLICT UPDATE | ✓ |
| api_keys | user_id, key_enc, iv, tag；config | keys.js PUT UPSERT（五列全写）；DELETE | ✓（config 同上兜底） |

审计结论：缺失列仅 tasks.error 一处（已修复）；其余全部写入点与建表定义一一对应。迁移全部幂等（ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS），Neon 现库无需手工操作，服务重启即生效。
