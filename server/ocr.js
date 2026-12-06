/* ocr.js —— 扫描件 OCR 兜底（v1.5）：tesseract.js 识别 + pdfjs 前两页渲染
 *
 * 设计要点（成本/弱 CPU 控制，权衡已在 API.md 留痕）：
 * · 仅对「文字层不足」的 PDF 触发（正常 PDF 零开销）；只 OCR 第 1–2 页（摘要通常在首页）；
 * · worker 懒加载单例：chi_sim+eng 语言包首次从 CDN 加载约 15MB（首个扫描件额外 15–30 秒），进程内缓存；
 * · 全局队列限并发 1（Render 免费层 0.1 CPU，避免 OCR 并发拖垮实例）；
 * · 单篇超时由调用方 withTimeout（默认 60 秒）控制，超时按「降级题录」处理；
 * · 页面栅格化使用 @napi-rs/canvas（预编译二进制，Render 免编译可用）——Node 端 pdfjs 渲染必需 canvas 实现。 */

let _worker = null;      /* tesseract worker 单例（懒加载） */
let _chain = Promise.resolve(); /* 全局串行队列：OCR 并发恒为 1 */

/* 关键顺序（v1.5 实测缺陷修复）：pdfjs 在模块加载时检查 DOMMatrix/Path2D/ImageData，
 * 本模块必须先于任何 pdfjs require 补齐全局（含 Path2D），否则渲染报
 * "Worker task was terminated"，扫描件全量降级（D4 五篇复现，见台账） */
try {
  const _napi = require("@napi-rs/canvas");
  if (typeof global.DOMMatrix === "undefined" && _napi.DOMMatrix) global.DOMMatrix = _napi.DOMMatrix;
  if (typeof global.Path2D === "undefined" && _napi.Path2D) global.Path2D = _napi.Path2D;
  if (typeof global.ImageData === "undefined" && _napi.ImageData) global.ImageData = _napi.ImageData;
} catch (e) { /* canvas 缺失时走既有降级路径，不阻断启动 */ }

/* 懒加载 worker：失败时清空单例，下次调用重试（避免坏 worker 卡死整个队列） */
async function getWorker() {
  if (_worker) return _worker;
  const T = require("tesseract.js");
  _worker = await T.createWorker("chi_sim+eng");
  return _worker;
}

/* 全局串行队列：job 依次执行；单 job 失败不影响队列后续任务 */
function enqueue(job) {
  const p = _chain.then(job);
  _chain = p.catch(() => {});
  return p;
}

/* pdfjs 中间画布工厂（v1.5 实测缺陷修复②）：pdfjs 默认 NodeCanvasFactory 在
 * _createCanvas 里 require('canvas') 原生包（未安装）——第 2 页起含 SMask/图案
 * 的页面触发中间画布创建即抛 "Cannot find module 'canvas'"，整个渲染失败。
 * 以 @napi-rs/canvas 实现同形状工厂（create/reset/destroy），经 getDocument 传入。 */
const napiCanvasFactory = {
  create(width, height) {
    if (width <= 0 || height <= 0) throw new Error("Invalid canvas size");
    const canvas = require("@napi-rs/canvas").createCanvas(width, height);
    return { canvas, context: canvas.getContext("2d") };
  },
  reset(entry, width, height) {
    entry.canvas.width = width;
    entry.canvas.height = height;
  },
  destroy(entry) {
    entry.canvas.width = 0;
    entry.canvas.height = 0;
    entry.canvas = null;
    entry.context = null;
  },
};

/* OCR 前 N 页：返回 { text }；任何异常向上抛（调用方按降级处理）
 * buf：PDF 原始 Buffer；渲染 scale=2（约 300dpi 等效，控时控成本的精度取舍） */
async function ocrPdfPages(buf, opts) {
  const maxPages = (opts && opts.maxPages) || 2;
  const scale = (opts && opts.scale) || 2;
  return enqueue(async () => {
    const worker = await getWorker();
    const pdfjsLib = require("pdfjs-dist/legacy/build/pdf.js");
    const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, canvasFactory: napiCanvasFactory }).promise;
    let text = "";
    try {
      const pages = Math.min(doc.numPages, maxPages);
      for (let i = 1; i <= pages; i++) {
        const page = await doc.getPage(i);
        const vp = page.getViewport({ scale });
        const canvas = require("@napi-rs/canvas").createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
        const ctx = canvas.getContext("2d");
        /* 白底填充：扫描件常带透明通道/噪声，白底提升识别稳定性 */
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const png = canvas.toBuffer("image/png");
        const r = await worker.recognize(png);
        text += ((r && r.data && r.data.text) || "") + "\n";
        /* 弱 CPU 早停（Render 免费层 0.1 CPU 实测单页可达 60s+）：
         * 摘要通常在第 1 页，文本量足够（≥200 有效字符）即不再 OCR 第 2 页 */
        if (text.replace(/\s/g, "").length >= 200) break;
      }
    } finally {
      try { await doc.destroy(); } catch (e) { /* 释放失败不影响结果 */ }
    }
    return { text: text.trim() };
  });
}

module.exports = { ocrPdfPages };
