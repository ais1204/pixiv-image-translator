"use strict";

/* ================= 定数 ================= */

const LANGS = {
  "ja":      { label: "日本語",       ocr: "jpn",     ocrVert: "jpn_vert",     web: "ja" },
  "zh-Hans": { label: "中国語(簡体)", ocr: "chi_sim", ocrVert: "chi_sim_vert", web: "zh" },
  "zh-Hant": { label: "中国語(繁体)", ocr: "chi_tra", ocrVert: "chi_tra_vert", web: "zh-Hant" },
  "ko":      { label: "韓国語",       ocr: "kor",     ocrVert: "kor_vert",     web: "ko" },
  "en":      { label: "英語",         ocr: "eng",     ocrVert: "eng",          web: "en" },
};

// LanguageDetector の戻り値 → 上の言語キー
const DETECT_MAP = { "ja": "ja", "zh": "zh-Hans", "zh-Hant": "zh-Hant", "ko": "ko", "en": "en" };

// DeepL API の言語コード（sourceは簡体/繁体の区別なし）
const DEEPL_LANG = {
  "ja":      { src: "JA", tgt: "JA" },
  "zh-Hans": { src: "ZH", tgt: "ZH" },
  "zh-Hant": { src: "ZH", tgt: "ZH-HANT" },
  "ko":      { src: "KO", tgt: "KO" },
  "en":      { src: "EN", tgt: "EN-US" },
};

// OCRの言語データCDN（初回のみDL、以後はIndexedDBにキャッシュされる）
// _fast=軽量・高速 / _best=高精度・大きめで低速
const TESS_BASE = "https://tessdata.projectnaptha.com/";

// Gemini
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
const GEMINI_DEFAULT_MODEL = "gemini-3.1-flash-lite";

const $ = (s) => document.querySelector(s);
const els = {
  src: $("#src-lang"), tgt: $("#tgt-lang"),
  engine: $("#engine"),
  deeplRow: $("#deepl-row"), deeplKey: $("#deepl-key"),
  btnDeeplTest: $("#btn-deepl-test"), deeplUsage: $("#deepl-usage"),
  geminiRow: $("#gemini-row"), geminiNote: $("#gemini-note"),
  geminiKey: $("#gemini-key"), geminiModel: $("#gemini-model"),
  btnGeminiTest: $("#btn-gemini-test"),
  vertical: $("#opt-vertical"), autoDetect: $("#opt-autodetect"), autoRun: $("#opt-autorun"),
  best: $("#opt-best"), overlayOpt: $("#opt-overlay"),
  status: $("#status"), progress: $("#progress"), bar: $("#progress-bar"),
  previewWrap: $("#preview-wrap"), canvas: $("#preview-canvas"),
  stage: $("#canvas-stage"), selBox: $("#sel-box"), overlay: $("#overlay"),
  btnFull: $("#btn-full"), btnCancel: $("#btn-cancel"), btnSave: $("#btn-save"),
  results: $("#results"), empty: $("#empty-state"),
  manualText: $("#manual-text"), btnManual: $("#btn-manual"),
  langHint: $("#lang-hint"), dlRetry: $("#dl-retry"), btnDlRetry: $("#btn-dl-retry"),
};

/* ================= 状態 ================= */

let imageLoaded = false;
let wholeOcrCanvas = null;   // 全体OCR用の縮小コピー（速度対策）
let busy = false;
let cancelRequested = false;
let lastJobTs = 0;
let lastRegion = null;       // 直前の処理範囲（やり直しに使う）
let pendingTranslation = null; // OCR済みだが翻訳が未完了のときの退避 { segs, srcKey, tgtKey, region, conf }
let lastSegments = [];       // オーバーレイ用：現在表示中のセグメント（{text, translation, box}）

let worker = null;
let workerKey = "";          // langs + langPath の組み合わせで再生成を判定
let visionAbort = null;      // Geminiリクエストの中止用
const translators = new Map(); // "src>tgt" -> Translator | null(利用不可)
let detector = null;
let detectorTried = false;

/* ================= UIヘルパ ================= */

function setStatus(msg, cls = "") {
  els.status.textContent = msg || "";
  els.status.className = "status" + (cls ? " " + cls : "");
}
function setError(msg) { setStatus(msg, "error"); }
function showBar(v) { els.progress.hidden = !v; if (!v) els.bar.style.width = "0%"; }
function setBar(p) { els.bar.style.width = Math.round((p || 0) * 100) + "%"; }
function hideLangHint() { els.langHint.hidden = true; }
function showRetry(label) {
  els.btnDlRetry.textContent = label || "翻訳を再試行";
  els.dlRetry.hidden = false;
}
function hideRetry() { els.dlRetry.hidden = true; }

/* ================= 設定 ================= */

function populateSelects() {
  for (const [key, v] of Object.entries(LANGS)) {
    els.src.add(new Option(v.label, key));
    els.tgt.add(new Option(v.label, key));
  }
  els.src.value = "zh-Hans";
  els.tgt.value = "ja";
}

function applyEngineVisibility() {
  const e = els.engine.value;
  els.deeplRow.hidden = e !== "deepl";
  els.geminiRow.hidden = e !== "gemini";
  els.geminiNote.hidden = e !== "gemini";
  if (e !== "deepl") els.deeplUsage.textContent = "";
}

async function loadSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  if (!settings) { applyEngineVisibility(); return; }
  if (LANGS[settings.src]) els.src.value = settings.src;
  if (LANGS[settings.tgt]) els.tgt.value = settings.tgt;
  if (["deepl", "chrome", "gemini"].includes(settings.engine)) els.engine.value = settings.engine;
  if (typeof settings.deeplKey === "string") els.deeplKey.value = settings.deeplKey;
  if (typeof settings.geminiKey === "string") els.geminiKey.value = settings.geminiKey;
  if (settings.geminiModel) els.geminiModel.value = settings.geminiModel;
  els.vertical.checked = !!settings.vertical;
  els.autoDetect.checked = settings.autoDetect !== false;
  els.autoRun.checked = settings.autoRun !== false;
  els.best.checked = !!settings.best;
  els.overlayOpt.checked = !!settings.overlay;
  applyEngineVisibility();
}

function saveSettings() {
  chrome.storage.local.set({
    settings: {
      src: els.src.value,
      tgt: els.tgt.value,
      engine: els.engine.value,
      deeplKey: els.deeplKey.value,
      geminiKey: els.geminiKey.value,
      geminiModel: els.geminiModel.value,
      vertical: els.vertical.checked,
      autoDetect: els.autoDetect.checked,
      autoRun: els.autoRun.checked,
      best: els.best.checked,
      overlay: els.overlayOpt.checked,
    },
  });
}

/* ================= ジョブ受信 ================= */

async function checkPendingJob() {
  const { pendingJob } = await chrome.storage.session.get("pendingJob");
  if (pendingJob) handleJob(pendingJob);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes.pendingJob && changes.pendingJob.newValue) {
    handleJob(changes.pendingJob.newValue);
  }
});

async function handleJob(job) {
  if (!job || job.ts === lastJobTs) return;
  lastJobTs = job.ts;
  chrome.storage.session.remove("pendingJob").catch(() => {});
  els.empty.hidden = true;
  hideLangHint();
  hideRetry();
  lastSegments = [];
  clearOverlay();
  updateSaveButton();
  try {
    setStatus("画像を取得中…");
    const resp = await fetch(job.imageUrl, { credentials: "omit" });
    if (!resp.ok) {
      throw new Error(
        `画像の取得に失敗しました (HTTP ${resp.status})` +
        (resp.status === 403 ? " — chrome://extensions で拡張機能を再読み込みしてみてください" : "")
      );
    }
    const bmp = await createImageBitmap(await resp.blob());
    prepareCanvases(bmp);
    bmp.close();
    els.previewWrap.hidden = false;
    imageLoaded = true;
    lastRegion = null;
    els.selBox.hidden = true;

    if (els.autoDetect.checked && job.hintText) await applyHintDetection(job.hintText);

    const big = Math.max(els.canvas.width, els.canvas.height) > 2600;
    if (els.autoRun.checked && !big) {
      runPipeline(null);
    } else {
      setStatus(
        big
          ? "大きい画像です。吹き出しをドラッグ選択するのがおすすめです（「全体を翻訳」も可）"
          : "「全体を翻訳」を押すか、画像上をドラッグして範囲を選択してください"
      );
    }
  } catch (e) {
    setError((e && e.message) || String(e));
  }
}

function prepareCanvases(bmp) {
  // プレビュー兼OCR元canvas（最大4096pxに制限）
  const MAX = 4096;
  const k = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * k);
  const h = Math.round(bmp.height * k);
  els.canvas.width = w;
  els.canvas.height = h;
  els.canvas.getContext("2d", { willReadFrequently: true }).drawImage(bmp, 0, 0, w, h);

  // 全体OCR用の縮小グレースケールコピー（速度優先。高精度モードは少し大きめに）
  const MAX2 = els.best.checked ? 2400 : 1800;
  const k2 = Math.min(1, MAX2 / Math.max(w, h));
  wholeOcrCanvas = document.createElement("canvas");
  wholeOcrCanvas.width = Math.max(1, Math.round(w * k2));
  wholeOcrCanvas.height = Math.max(1, Math.round(h * k2));
  const ctx = wholeOcrCanvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.filter = "grayscale(1)";
  ctx.drawImage(els.canvas, 0, 0, wholeOcrCanvas.width, wholeOcrCanvas.height);
}

/* ================= 範囲選択 ================= */

let dragStart = null;

els.stage.addEventListener("pointerdown", (e) => {
  if (!imageLoaded || busy || e.button !== 0) return;
  const r = els.canvas.getBoundingClientRect();
  dragStart = { x: e.clientX - r.left, y: e.clientY - r.top };
  els.stage.setPointerCapture(e.pointerId);
  els.selBox.hidden = false;
  updateSelBox(dragStart.x, dragStart.y, 0, 0);
  e.preventDefault();
});

els.stage.addEventListener("pointermove", (e) => {
  if (!dragStart) return;
  const r = els.canvas.getBoundingClientRect();
  const x = Math.min(Math.max(0, e.clientX - r.left), r.width);
  const y = Math.min(Math.max(0, e.clientY - r.top), r.height);
  updateSelBox(
    Math.min(dragStart.x, x),
    Math.min(dragStart.y, y),
    Math.abs(x - dragStart.x),
    Math.abs(y - dragStart.y)
  );
});

els.stage.addEventListener("pointerup", (e) => {
  if (!dragStart) return;
  const r = els.canvas.getBoundingClientRect();
  const x = Math.min(Math.max(0, e.clientX - r.left), r.width);
  const y = Math.min(Math.max(0, e.clientY - r.top), r.height);
  const sel = {
    x: Math.min(dragStart.x, x),
    y: Math.min(dragStart.y, y),
    w: Math.abs(x - dragStart.x),
    h: Math.abs(y - dragStart.y),
  };
  dragStart = null;
  if (sel.w < 14 || sel.h < 14) {
    els.selBox.hidden = true;
    return;
  }
  const scale = els.canvas.width / r.width;
  runPipeline({
    left: Math.round(sel.x * scale),
    top: Math.round(sel.y * scale),
    width: Math.round(sel.w * scale),
    height: Math.round(sel.h * scale),
  });
});

function updateSelBox(x, y, w, h) {
  const s = els.selBox.style;
  s.left = x + "px";
  s.top = y + "px";
  s.width = w + "px";
  s.height = h + "px";
}

/* ================= OCR ================= */

function langPath() {
  return TESS_BASE + (els.best.checked ? "4.0.0_best" : "4.0.0_fast");
}

async function getWorker(langs) {
  const path = langPath();
  const key = langs + "|" + path;
  if (worker && workerKey === key) return worker;
  if (worker) {
    try { await worker.terminate(); } catch {}
    worker = null;
    workerKey = "";
  }
  setStatus(`OCRモデルを準備中 (${langs}${els.best.checked ? " / 高精度" : ""})… 初回は数MBダウンロードします`);
  const w = await Tesseract.createWorker(langs, 1, {
    workerPath: chrome.runtime.getURL("vendor/tesseract/worker.min.js"),
    corePath: chrome.runtime.getURL("vendor/tesseract/core"),
    langPath: path,
    workerBlobURL: false, // 拡張機能のCSPでは blob: worker が使えないため必須
    logger: (m) => {
      if (m.status === "recognizing text") {
        showBar(true);
        setBar(m.progress);
      }
    },
  });
  worker = w;
  workerKey = key;
  return w;
}

// OCR入力canvasと、そのbbox→プレビューcanvas座標への変換関数を返す
function makeOcrInput(region) {
  if (!region) {
    const f = els.canvas.width / wholeOcrCanvas.width; // 縦横同一比率
    return {
      canvas: wholeOcrCanvas,
      toCanvas: (b) => ({ x0: b.x0 * f, y0: b.y0 * f, x1: b.x1 * f, y1: b.y1 * f }),
    };
  }
  // 選択範囲は等倍で切り出し、小さければ2倍に拡大（小さい文字対策）
  const up = Math.max(region.width, region.height) < 700 ? 2 : 1;
  const c = document.createElement("canvas");
  c.width = Math.max(1, region.width * up);
  c.height = Math.max(1, region.height * up);
  const ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.filter = "grayscale(1) contrast(1.25)";
  ctx.drawImage(
    els.canvas,
    region.left, region.top, region.width, region.height,
    0, 0, c.width, c.height
  );
  return {
    canvas: c,
    toCanvas: (b) => ({
      x0: region.left + b.x0 / up,
      y0: region.top + b.y0 / up,
      x1: region.left + b.x1 / up,
      y1: region.top + b.y1 / up,
    }),
  };
}

// 1段落を1行にまとめる（CJKは行間の余計な空白を除去）
function normalizeSeg(raw, cjk) {
  const lines = String(raw)
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (cjk ? s.replace(/(?<=[^\x00-\x7F])[ \t]+(?=[^\x00-\x7F])/g, "") : s));
  if (!lines.length) return "";
  return lines.join(cjk ? "" : " ").replace(/\s{2,}/g, " ").trim();
}

function isMeaningful(s) {
  return s.replace(/[\s\p{P}\p{S}]/gu, "").length >= 2;
}

// Tesseract結果から段落（テキスト＋bbox）を集める。v5/v6のblocks構造とv4のflat構造の両対応。
function collectParagraphs(data) {
  const res = [];
  if (data && Array.isArray(data.blocks) && data.blocks.length) {
    for (const b of data.blocks) {
      const ps = Array.isArray(b.paragraphs) && b.paragraphs.length ? b.paragraphs : [b];
      for (const p of ps) res.push({ text: p.text || "", bbox: p.bbox || b.bbox });
    }
  } else if (data && Array.isArray(data.paragraphs) && data.paragraphs.length) {
    for (const p of data.paragraphs) res.push({ text: p.text || "", bbox: p.bbox });
  }
  return res;
}

// bbox付きセグメント配列を構築。段落が取れなければテキストのみにフォールバック。
function buildOcrSegments(data, srcKey, toCanvas) {
  const cjk = srcKey !== "en";
  const out = [];
  for (const p of collectParagraphs(data)) {
    const t = normalizeSeg(p.text, cjk);
    if (!isMeaningful(t)) continue;
    out.push({ text: t, translation: null, box: p.bbox ? toCanvas(p.bbox) : null });
  }
  if (!out.length) {
    for (const t of cleanSegments(data.text || "", srcKey)) {
      out.push({ text: t, translation: null, box: null });
    }
  }
  return out;
}

// テキストのみのフォールバック用
function cleanSegments(raw, srcKey) {
  const cjk = srcKey !== "en";
  const segs = [];
  for (const para of String(raw).split(/\n{2,}/)) {
    const joined = normalizeSeg(para, cjk);
    if (isMeaningful(joined)) segs.push(joined);
  }
  return segs;
}

/* ================= オーバーレイ ================= */

function clearOverlay() {
  if (els.overlay) els.overlay.innerHTML = "";
}

function renderOverlay() {
  clearOverlay();
  if (!els.overlayOpt.checked) return;
  const cw = els.canvas.width, ch = els.canvas.height;
  if (!cw || !ch) return;
  for (const s of lastSegments) {
    if (!s.box || !s.translation) continue;
    const b = s.box;
    const x0 = Math.max(0, Math.min(b.x0, b.x1));
    const y0 = Math.max(0, Math.min(b.y0, b.y1));
    const x1 = Math.min(cw, Math.max(b.x0, b.x1));
    const y1 = Math.min(ch, Math.max(b.y0, b.y1));
    if (x1 - x0 < 4 || y1 - y0 < 4) continue;
    const box = document.createElement("div");
    box.className = "ov-box";
    box.style.left = (x0 / cw * 100) + "%";
    box.style.top = (y0 / ch * 100) + "%";
    box.style.width = ((x1 - x0) / cw * 100) + "%";
    box.style.height = ((y1 - y0) / ch * 100) + "%";
    const span = document.createElement("span");
    span.textContent = s.translation;
    box.appendChild(span);
    // 吹き出しの背景色をサンプリングして自然に馴染ませる
    if (s.bg === undefined) s.bg = sampleBoxColor(s.box);
    const bg = s.bg || { r: 255, g: 255, b: 255 };
    box.style.background = `rgba(${bg.r}, ${bg.g}, ${bg.b}, 0.95)`;
    span.style.color = luma(bg) > 140 ? "#111" : "#fff";
    els.overlay.appendChild(box);
  }
  // レイアウト確定後にフォントサイズをボックスに合わせて縮小
  requestAnimationFrame(() => {
    for (const box of els.overlay.children) fitOverlayText(box);
  });
}

function fitOverlayText(box) {
  const span = box.firstElementChild;
  if (!span) return;
  const maxH = box.clientHeight, maxW = box.clientWidth;
  if (maxH <= 0 || maxW <= 0) return;
  let fs = Math.max(8, Math.min(22, Math.floor(maxH * 0.6)));
  span.style.fontSize = fs + "px";
  let guard = 0;
  while (fs > 7 && (span.offsetHeight > maxH || span.scrollWidth > maxW) && guard < 40) {
    fs -= 1;
    span.style.fontSize = fs + "px";
    guard += 1;
  }
}

// 表示サイズ変化時にオーバーレイのフォントを再フィット
let fitTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => {
    for (const box of els.overlay.children) fitOverlayText(box);
  }, 150);
}, { passive: true });

/* ================= 背景色サンプリング / 翻訳画像の書き出し ================= */

function luma(c) {
  return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
}

// box領域の最頻色（≒吹き出しの地の色）をサンプリング。textはノイズなので量子化した最頻値を採用。
function sampleBoxColor(box) {
  try {
    const ctx = els.canvas.getContext("2d", { willReadFrequently: true });
    const x = Math.max(0, Math.floor(Math.min(box.x0, box.x1)));
    const y = Math.max(0, Math.floor(Math.min(box.y0, box.y1)));
    const w = Math.min(els.canvas.width - x, Math.ceil(Math.abs(box.x1 - box.x0)));
    const h = Math.min(els.canvas.height - y, Math.ceil(Math.abs(box.y1 - box.y0)));
    if (w < 2 || h < 2) return null;
    const img = ctx.getImageData(x, y, w, h).data;
    const total = w * h;
    const stride = Math.max(1, Math.floor(total / 1500));
    const counts = new Map();
    const sums = new Map();
    for (let i = 0; i < total; i += stride) {
      const o = i * 4;
      if (img[o + 3] < 128) continue; // 透明はスキップ
      const r = img[o], g = img[o + 1], b = img[o + 2];
      const key = ((r & 0xE0) << 16) | ((g & 0xE0) << 8) | (b & 0xE0);
      counts.set(key, (counts.get(key) || 0) + 1);
      const s = sums.get(key) || [0, 0, 0];
      s[0] += r; s[1] += g; s[2] += b;
      sums.set(key, s);
    }
    let best = -1, bk = -1;
    for (const [k, c] of counts) { if (c > best) { best = c; bk = k; } }
    if (bk < 0) return null;
    const s = sums.get(bk), n = counts.get(bk);
    return { r: Math.round(s[0] / n), g: Math.round(s[1] / n), b: Math.round(s[2] / n) };
  } catch {
    return null; // canvasがtaintされている等
  }
}

function roundRectPath(ctx, x, y, w, h, r) {
  if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); return; }
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// 幅maxWに収まるよう改行（空白ありは単語単位、CJKは文字単位）。改行文字も尊重。
function wrapText(ctx, text, maxW) {
  const lines = [];
  for (const para of String(text).split("\n")) {
    const hasSpace = /\s/.test(para);
    const units = hasSpace ? para.split(/\s+/).filter(Boolean) : Array.from(para);
    let cur = "";
    for (const u of units) {
      const test = hasSpace ? (cur ? cur + " " + u : u) : cur + u;
      if (cur && ctx.measureText(test).width > maxW) {
        lines.push(cur);
        cur = u;
      } else {
        cur = test;
      }
    }
    if (cur) lines.push(cur);
  }
  return lines.length ? lines : [String(text)];
}

// box内に収まる最大フォントで中央揃え描画
function fitAndDrawText(ctx, text, cx, cy, maxW, maxH) {
  const family = '"Hiragino Sans", "Yu Gothic UI", Meiryo, sans-serif';
  let fs = Math.max(8, Math.min(48, Math.floor(maxH * 0.6)));
  let lines = [];
  for (; fs >= 8; fs--) {
    ctx.font = `700 ${fs}px ${family}`;
    lines = wrapText(ctx, text, maxW);
    const lh = fs * 1.15;
    const fits = lines.length * lh <= maxH && lines.every((l) => ctx.measureText(l).width <= maxW);
    if (fits) break;
  }
  ctx.font = `700 ${fs}px ${family}`;
  const lh = fs * 1.15;
  const startY = cy - (lines.length - 1) * lh / 2;
  lines.forEach((l, i) => ctx.fillText(l, cx, startY + i * lh));
}

function drawOverlayBox(ctx, seg) {
  const b = seg.box;
  const x = Math.min(b.x0, b.x1), y = Math.min(b.y0, b.y1);
  const w = Math.abs(b.x1 - b.x0), h = Math.abs(b.y1 - b.y0);
  if (w < 4 || h < 4) return;
  const bg = seg.bg || sampleBoxColor(seg.box) || { r: 255, g: 255, b: 255 };
  ctx.save();
  ctx.fillStyle = `rgba(${bg.r}, ${bg.g}, ${bg.b}, 0.95)`;
  roundRectPath(ctx, x, y, w, h, Math.min(6, h * 0.15));
  ctx.fill();
  ctx.fillStyle = luma(bg) > 140 ? "#111" : "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const pad = Math.max(2, w * 0.05);
  fitAndDrawText(ctx, seg.translation, x + w / 2, y + h / 2, w - pad * 2, h - pad * 2);
  ctx.restore();
}

function exportTranslatedImage() {
  if (!imageLoaded) { setError("画像がありません"); return; }
  const withBoxes = lastSegments.filter((s) => s.box && s.translation);
  if (!withBoxes.length) {
    setError("重ねられる訳文がありません（位置情報付きの翻訳が必要です。Geminiが最も正確）");
    return;
  }
  const out = document.createElement("canvas");
  out.width = els.canvas.width;
  out.height = els.canvas.height;
  const octx = out.getContext("2d");
  octx.drawImage(els.canvas, 0, 0);
  for (const s of withBoxes) drawOverlayBox(octx, s);
  out.toBlob((blob) => {
    if (!blob) { setError("画像の書き出しに失敗しました"); return; }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    a.href = url;
    a.download = `translated-${ts}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(`翻訳画像を保存しました（${withBoxes.length}件を合成）`, "ok");
  }, "image/png");
}

function updateSaveButton() {
  if (!els.btnSave) return;
  els.btnSave.hidden = !lastSegments.some((s) => s.box && s.translation);
}

/* ================= 翻訳: DeepL API ================= */

function deeplKeyValue() {
  return (els.deeplKey.value || "").trim();
}

function deeplBase(key) {
  return key.endsWith(":fx") ? "https://api-free.deepl.com" : "https://api.deepl.com";
}

function deeplErrorMessage(status) {
  if (status === 401 || status === 403) return "DeepL APIキーが無効です。キーを確認してください";
  if (status === 456) return "DeepLの無料枠（50万字/月）を使い切りました。来月まで待つか、エンジンを切り替えてください";
  if (status === 429) return "DeepLへのリクエストが多すぎます。少し待ってから再試行してください";
  return `DeepL APIエラー (HTTP ${status})`;
}

async function deeplTranslate(texts, srcKey, tgtKey, { omitSource = false } = {}) {
  const key = deeplKeyValue();
  if (!key) {
    throw new Error("DeepL APIキーが未設定です。上部の入力欄に貼り付けてください（deepl.com/pro-api で無料登録）");
  }
  if (!omitSource && srcKey === tgtKey) return texts.slice();
  const body = { text: texts, target_lang: DEEPL_LANG[tgtKey].tgt };
  if (!omitSource) body.source_lang = DEEPL_LANG[srcKey].src;
  const resp = await fetch(deeplBase(key) + "/v2/translate", {
    method: "POST",
    headers: {
      "Authorization": "DeepL-Auth-Key " + key,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(deeplErrorMessage(resp.status));
  const data = await resp.json();
  refreshDeeplUsage(true).catch(() => {});
  return (data.translations || []).map((t) => t.text);
}

async function refreshDeeplUsage(silent) {
  const key = deeplKeyValue();
  if (!key) {
    if (!silent) setError("DeepL APIキーが未設定です");
    return;
  }
  const resp = await fetch(deeplBase(key) + "/v2/usage", {
    headers: { "Authorization": "DeepL-Auth-Key " + key },
  });
  if (!resp.ok) {
    els.deeplUsage.textContent = "";
    if (!silent) setError(deeplErrorMessage(resp.status));
    return;
  }
  const u = await resp.json();
  els.deeplUsage.textContent =
    `使用量 ${Number(u.character_count).toLocaleString()} / ${Number(u.character_limit).toLocaleString()}字`;
  if (!silent) setStatus("DeepL接続OK", "ok");
}

/* ================= 翻訳: Gemini API（画像ごと / テキスト） ================= */

function geminiKeyValue() {
  return (els.geminiKey.value || "").trim();
}

function geminiModelValue() {
  return (els.geminiModel.value || "").trim() || GEMINI_DEFAULT_MODEL;
}

function geminiErrorMessage(status) {
  if (status === 400) return "Geminiリクエストが不正です（モデル名やキーを確認）";
  if (status === 401 || status === 403) return "Gemini APIキーが無効か、権限がありません";
  if (status === 404) return "指定のGeminiモデルが見つかりません（モデル名を確認）";
  if (status === 429) return "Geminiのレート制限/無料枠に達しました。少し待つか、明日再試行してください";
  if (status >= 500) return "Gemini側の一時エラーです。少し待って再試行してください";
  return `Gemini APIエラー (HTTP ${status})`;
}

// 領域(or全体)を JPEG base64 にして返す（色つき・最大1600px）
function visionImageBase64(region) {
  const MAX = 1600;
  let sx = 0, sy = 0, sw = els.canvas.width, sh = els.canvas.height;
  if (region) { sx = region.left; sy = region.top; sw = region.width; sh = region.height; }
  const k = Math.min(1, MAX / Math.max(sw, sh));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(sw * k));
  c.height = Math.max(1, Math.round(sh * k));
  const ctx = c.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(els.canvas, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.92).split(",")[1];
}

async function geminiCall(body, { abortable = false } = {}) {
  const key = geminiKeyValue();
  if (!key) {
    throw new Error("Gemini APIキーが未設定です。上部の入力欄に貼り付けてください（aistudio.google.com/apikey で無料取得）");
  }
  const url = GEMINI_BASE + encodeURIComponent(geminiModelValue()) + ":generateContent";
  const opts = {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify(body),
  };
  if (abortable) {
    visionAbort = new AbortController();
    opts.signal = visionAbort.signal;
  }
  const resp = await fetch(url, opts);
  if (!resp.ok) {
    let msg = geminiErrorMessage(resp.status);
    try {
      const j = await resp.json();
      if (j && j.error && j.error.message) msg += " — " + j.error.message;
    } catch {}
    throw new Error(msg);
  }
  return resp.json();
}

function geminiExtractText(data) {
  const cand = data && data.candidates && data.candidates[0];
  if (!cand) {
    const br = data && data.promptFeedback && data.promptFeedback.blockReason;
    if (br) throw new Error("Geminiが入力をブロックしました（" + br + "）");
    return "";
  }
  if (cand.finishReason && cand.finishReason !== "STOP" && !(cand.content && cand.content.parts)) {
    throw new Error("Geminiが応答を返しませんでした（" + cand.finishReason + "）");
  }
  const parts = (cand.content && cand.content.parts) || [];
  return parts.map((p) => p.text || "").join("");
}

// Geminiの box_2d ([ymin,xmin,ymax,xmax] 0-1000) → 0..1 の割合 boxへ
function parseBox2d(b) {
  if (!Array.isArray(b) || b.length !== 4) return null;
  const n = b.map(Number);
  if (n.some((v) => !isFinite(v))) return null;
  const [ymin, xmin, ymax, xmax] = n;
  const box = {
    x0: Math.min(xmin, xmax) / 1000,
    y0: Math.min(ymin, ymax) / 1000,
    x1: Math.max(xmin, xmax) / 1000,
    y1: Math.max(ymin, ymax) / 1000,
  };
  // 明らかに範囲外なら無効扱い
  if (box.x1 <= box.x0 || box.y1 <= box.y0 || box.x1 > 1.5 || box.y1 > 1.5) return null;
  return box;
}

// 画像 → [{text, translation, box01}]
async function geminiVision(region, srcKey, tgtKey) {
  const tgtLabel = LANGS[tgtKey].label;
  const srcLabel = LANGS[srcKey] ? LANGS[srcKey].label : "自動判定";
  const prompt =
`あなたはマンガ・イラスト・SNS画像の翻訳者です。この画像に写っている文字（縦書き・手書き・装飾フォント・効果音も含む）をすべて読み取り、${tgtLabel}に翻訳してください。
ルール:
- 吹き出しやテキストブロックごとに1セグメントに分割し、自然な読み順（右上→左下など）で並べる。
- 話者の口調・ニュアンス・感情を反映した自然な${tgtLabel}にする。
- original には読み取った原文、translation には${tgtLabel}訳を入れる。
- box_2d には、そのテキストが画像内で占める矩形を [ymin, xmin, ymax, xmax] の形式で、画像全体を0〜1000に正規化した整数で入れる。
- 画像内に文字が無ければ空配列を返す。
- 原文の言語ヒント: ${srcLabel}`;

  const body = {
    contents: [{
      parts: [
        { text: prompt },
        { inline_data: { mime_type: "image/jpeg", data: visionImageBase64(region) } },
      ],
    }],
    generationConfig: {
      temperature: 0.3,
      responseMimeType: "application/json",
      responseSchema: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            original: { type: "STRING" },
            translation: { type: "STRING" },
            box_2d: { type: "ARRAY", items: { type: "INTEGER" } },
          },
          required: ["original", "translation"],
        },
      },
    },
  };

  const data = await geminiCall(body, { abortable: true });
  const text = geminiExtractText(data);
  if (!text.trim()) return [];
  let arr = null;
  try { arr = JSON.parse(text); }
  catch {
    const m = text.match(/\[[\s\S]*\]/);
    if (m) { try { arr = JSON.parse(m[0]); } catch {} }
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((s) => s && (s.original || s.translation))
    .map((s) => ({
      text: String(s.original || ""),
      translation: String(s.translation || ""),
      box01: parseBox2d(s.box_2d),
    }));
}

// テキスト → 訳文（手入力欄用）
async function geminiTranslateText(text, tgtKey) {
  const prompt =
`次のテキストを${LANGS[tgtKey].label}に自然な口語で翻訳してください。訳文のみを出力し、引用符や説明は付けないでください。

---
${text}`;
  const data = await geminiCall({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.3 },
  });
  const out = geminiExtractText(data).trim();
  if (!out) throw new Error("Geminiが訳を返しませんでした");
  return out;
}

async function geminiTest() {
  const key = geminiKeyValue();
  if (!key) { setError("Gemini APIキーが未設定です"); return; }
  setStatus("Geminiに接続中…");
  const resp = await fetch(GEMINI_BASE + encodeURIComponent(geminiModelValue()), {
    headers: { "x-goog-api-key": key },
  });
  if (!resp.ok) { setError(geminiErrorMessage(resp.status)); return; }
  const m = await resp.json();
  setStatus(`Gemini接続OK（${m.displayName || geminiModelValue()}）`, "ok");
}

/* ================= 翻訳: Chrome内蔵 Translator API ================= */

async function ensureTranslator(src, tgt) {
  const key = src + ">" + tgt;
  if (translators.has(key)) return translators.get(key);
  const avail = await Translator.availability({ sourceLanguage: src, targetLanguage: tgt });
  if (avail === "unavailable") {
    translators.set(key, null);
    return null;
  }
  if (avail !== "available") setStatus(`翻訳モデル (${src}→${tgt}) をダウンロード中…`);
  const t = await Translator.create({
    sourceLanguage: src,
    targetLanguage: tgt,
    monitor(m) {
      m.addEventListener("downloadprogress", (e) => {
        setStatus(`翻訳モデル (${src}→${tgt}) DL中 ${Math.round((e.loaded || 0) * 100)}%`);
      });
    },
  });
  translators.set(key, t);
  return t;
}

// 直接ペアが使えなければ英語を経由する
async function prepareTranslation(src, tgt) {
  if (src === tgt) return;
  if (!("Translator" in self)) {
    throw new Error("この Chrome は Translator API 非対応です（Chrome 138 以降が必要）。エンジンをDeepL/Geminiに切り替えることもできます");
  }
  if (await ensureTranslator(src, tgt)) return;
  const a = await ensureTranslator(src, "en");
  const b = await ensureTranslator("en", tgt);
  if (!a || !b) throw new Error(`言語ペア ${src}→${tgt} はこの環境では利用できません`);
}

async function translateText(text, src, tgt) {
  if (src === tgt) return text;
  const direct = translators.get(src + ">" + tgt);
  if (direct) return direct.translate(text);
  const a = translators.get(src + ">en");
  const b = translators.get("en>" + tgt);
  if (a && b) return b.translate(await a.translate(text));
  throw new Error("翻訳器が準備できていません");
}

/* ================= 言語自動判定 ================= */

async function getDetector() {
  if (detector || detectorTried) return detector;
  detectorTried = true;
  try {
    if (!("LanguageDetector" in self)) return null;
    if ((await LanguageDetector.availability()) === "unavailable") return null;
    detector = await LanguageDetector.create();
  } catch {
    detector = null;
  }
  return detector;
}

async function detectLangKey(text) {
  const d = await getDetector();
  if (!d || !text) return null;
  try {
    const res = await d.detect(text.slice(0, 800));
    const top = res && res[0];
    if (!top || (top.confidence || 0) < 0.5) return null;
    return DETECT_MAP[top.detectedLanguage] || null;
  } catch {
    return null;
  }
}

async function applyHintDetection(hint) {
  const key = await detectLangKey(hint);
  if (key && key !== els.src.value) {
    els.src.value = key;
    saveSettings();
    setStatus(`キャプションから原文言語を自動判定: ${LANGS[key].label}（違っていたら変更してください）`);
  }
}

async function maybeSuggestLanguage(text, srcKey) {
  if (!els.autoDetect.checked) return;
  const key = await detectLangKey(text);
  if (!key || key === srcKey) return;
  els.langHint.hidden = false;
  els.langHint.textContent = "";
  const span = document.createElement("span");
  span.textContent = `認識結果は ${LANGS[key].label} かも？`;
  const b = document.createElement("button");
  b.textContent = `${LANGS[key].label}でやり直す`;
  b.addEventListener("click", () => {
    els.src.value = key;
    saveSettings();
    hideLangHint();
    runPipeline(lastRegion);
  });
  els.langHint.append(span, b);
}

/* ================= メイン処理 ================= */

async function runPipeline(region) {
  if (!imageLoaded) {
    setError("先に画像を読み込んでください（pixiv/X上の🌐ボタン、または画像を右クリック）");
    return;
  }
  if (busy) return;
  busy = true;
  cancelRequested = false;
  els.btnCancel.hidden = false;
  hideLangHint();
  hideRetry();
  lastRegion = region;
  try {
    if (els.engine.value === "gemini") {
      await runVisionPipeline(region);
    } else {
      await runOcrPipeline(region);
    }
  } finally {
    busy = false;
    els.btnCancel.hidden = true;
    showBar(false);
    visionAbort = null;
  }
}

// Gemini: 画像を直接投げてOCR+翻訳+位置(bbox)を一括取得（Tesseract不要）
async function runVisionPipeline(region) {
  const srcKey = els.src.value;
  const tgtKey = els.tgt.value;
  try {
    setStatus("Geminiで画像を解析・翻訳中…");
    showBar(true);
    setBar(0.3);
    const raw = await geminiVision(region, srcKey, tgtKey);
    showBar(false);
    if (cancelRequested) { setStatus("中止しました"); return; }
    if (!raw.length) {
      setError("テキストを検出できませんでした。範囲を選択して再試行するか、別の画像でお試しください");
      return;
    }
    // Geminiの0..1割合bboxを、送った領域に合わせてプレビューcanvas座標へ
    const map = region
      ? (b) => ({
          x0: region.left + b.x0 * region.width, y0: region.top + b.y0 * region.height,
          x1: region.left + b.x1 * region.width, y1: region.top + b.y1 * region.height,
        })
      : (b) => ({
          x0: b.x0 * els.canvas.width, y0: b.y0 * els.canvas.height,
          x1: b.x1 * els.canvas.width, y1: b.y1 * els.canvas.height,
        });
    const segs = raw.map((s) => ({
      text: s.text,
      translation: s.translation,
      box: s.box01 ? map(s.box01) : null,
    }));
    showRun(segs, srcKey, tgtKey, region);
    setStatus(`完了 — Geminiが ${segs.length} 件を翻訳`, "ok");
    pendingTranslation = null;
  } catch (e) {
    showBar(false);
    if (cancelRequested || (e && e.name === "AbortError")) {
      setStatus("中止しました");
    } else {
      setError("Geminiエラー: " + ((e && e.message) || e));
    }
  }
}

// Chrome内蔵 / DeepL: Tesseractで文字認識してから翻訳
async function runOcrPipeline(region) {
  const engine = els.engine.value;
  const srcKey = els.src.value;
  const tgtKey = els.tgt.value;
  const L = LANGS[srcKey];
  const vertical = els.vertical.checked && srcKey !== "en";
  const ocrLang = vertical ? L.ocrVert : L.ocr;

  // Chrome内蔵の場合、翻訳モデルの準備はOCRと並行して開始
  const prepPromise = engine === "chrome"
    ? prepareTranslation(L.web, LANGS[tgtKey].web).then(() => null, (e) => e)
    : null;

  try {
    const input = makeOcrInput(region);
    const w = await getWorker(ocrLang);
    await w.setParameters({
      tessedit_pageseg_mode: vertical ? (region ? "5" : "3") : (region ? "6" : "3"),
      preserve_interword_spaces: "1",
    });
    setStatus(els.best.checked ? "文字を認識中…（高精度モードは時間がかかります）" : "文字を認識中…");
    showBar(true);
    const { data } = await w.recognize(input.canvas, {}, { text: true, blocks: true });
    showBar(false);

    const segs = buildOcrSegments(data, srcKey, input.toCanvas);
    if (!segs.length) {
      setError("テキストを検出できませんでした。吹き出し部分だけをドラッグ選択すると精度が上がります");
      return;
    }

    maybeSuggestLanguage(segs.map((s) => s.text).join("\n"), srcKey);

    // 翻訳フェーズに入る前に退避（失敗しても再試行できる）
    pendingTranslation = { segs, srcKey, tgtKey, region, conf: data.confidence };

    if (engine === "chrome") {
      const prepErr = await prepPromise;
      if (prepErr) {
        if (prepErr.name === "NotAllowedError") {
          showRetry("翻訳モデルをダウンロードして続行");
          setError("翻訳モデルのダウンロードには操作が必要です。下のボタンを押してください");
        } else {
          setError("翻訳の準備に失敗: " + (prepErr.message || prepErr));
          showRetry("翻訳を再試行");
        }
        return;
      }
    }

    await finishOcrTranslate(segs, srcKey, tgtKey, region, data.confidence);
  } catch (e) {
    if (cancelRequested) {
      setStatus("中止しました");
    } else if (e && e.name === "NotAllowedError") {
      showRetry("翻訳モデルをダウンロードして続行");
      setError("翻訳モデルのダウンロードには操作が必要です。下のボタンを押してください");
    } else {
      setError("エラー: " + ((e && e.message) || e));
      if (pendingTranslation) showRetry("翻訳を再試行");
    }
  }
}

// OCR済みセグメントを翻訳して表示（エンジンはChrome/DeepL）
async function finishOcrTranslate(segs, srcKey, tgtKey, region, conf) {
  const engine = els.engine.value;
  setStatus(engine === "deepl" ? "DeepLで翻訳中…" : "翻訳中…");
  await translateSegments(segs, srcKey, tgtKey, engine);
  showRun(segs, srcKey, tgtKey, region);
  const c = Math.round(conf || 0);
  setStatus(
    `完了 — OCR信頼度 ${c}%` +
      (c < 55 ? "（低め：範囲選択・「縦書き」・「高精度OCR」を試してみてください）" : ""),
    "ok"
  );
  pendingTranslation = null;
}

async function translateSegments(segs, srcKey, tgtKey, engine) {
  if (engine === "deepl") {
    const outs = await deeplTranslate(segs.map((s) => s.text), srcKey, tgtKey);
    segs.forEach((s, i) => { s.translation = outs[i] != null ? outs[i] : "(訳が返りませんでした)"; });
  } else {
    for (const s of segs) {
      try {
        s.translation = await translateText(s.text, LANGS[srcKey].web, LANGS[tgtKey].web);
      } catch (e) {
        s.translation = "(翻訳失敗: " + ((e && e.message) || e) + ")";
      }
    }
  }
}

/* ================= 結果表示 ================= */

// 結果リストへ追記し、オーバーレイを更新（範囲翻訳は積み上げ、全体翻訳は置き換え）
function showRun(segs, srcKey, tgtKey, region) {
  const run = startRunBlock(srcKey, tgtKey, region);
  for (const s of segs) appendPair(run, s.text, s.translation);
  if (region) lastSegments = lastSegments.concat(segs);
  else lastSegments = segs.slice();
  renderOverlay();
  updateSaveButton();
}

function startRunBlock(srcKey, tgtKey, region) {
  const div = document.createElement("div");
  div.className = "run";
  const head = document.createElement("div");
  head.className = "run-head";
  const time = new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  const engineLabel =
    els.engine.value === "deepl" ? "DeepL" :
    els.engine.value === "gemini" ? "Gemini" : "Chrome内蔵";
  head.textContent = `${LANGS[srcKey].label} → ${LANGS[tgtKey].label} ・ ${region ? "選択範囲" : "全体"} ・ ${engineLabel} ・ ${time}`;
  div.appendChild(head);
  els.results.prepend(div);
  while (els.results.children.length > 30) els.results.lastChild.remove();
  return div;
}

function appendPair(run, orig, trans) {
  const pair = document.createElement("div");
  pair.className = "pair";
  const o = document.createElement("div");
  o.className = "orig";
  o.textContent = orig;
  const t = document.createElement("div");
  t.className = "trans";
  t.textContent = trans;
  const tools = document.createElement("div");
  tools.className = "tools";
  const bc = document.createElement("button");
  bc.textContent = "訳をコピー";
  bc.addEventListener("click", () => navigator.clipboard.writeText(trans).catch(() => {}));
  tools.appendChild(bc);
  pair.append(o, t, tools);
  run.appendChild(pair);
}

/* ================= ボタン類 ================= */

els.btnFull.addEventListener("click", () => runPipeline(null));

els.btnSave.addEventListener("click", exportTranslatedImage);

els.btnCancel.addEventListener("click", async () => {
  cancelRequested = true;
  if (visionAbort) { try { visionAbort.abort(); } catch {} }
  if (worker) {
    try { await worker.terminate(); } catch {}
    worker = null;
    workerKey = "";
  }
});

els.btnDlRetry.addEventListener("click", async () => {
  if (!pendingTranslation) {
    hideRetry();
    return;
  }
  hideRetry();
  const { segs, srcKey, tgtKey, region, conf } = pendingTranslation;
  try {
    if (els.engine.value === "chrome") {
      await prepareTranslation(LANGS[srcKey].web, LANGS[tgtKey].web);
    }
    await finishOcrTranslate(segs, srcKey, tgtKey, region, conf);
  } catch (e) {
    setError("翻訳に失敗: " + ((e && e.message) || e));
    showRetry("翻訳を再試行");
  }
});

els.btnDeeplTest.addEventListener("click", () => {
  saveSettings();
  setStatus("DeepLに接続中…");
  refreshDeeplUsage(false).catch((e) => setError("接続失敗: " + ((e && e.message) || e)));
});

els.btnGeminiTest.addEventListener("click", () => {
  saveSettings();
  geminiTest().catch((e) => setError("接続失敗: " + ((e && e.message) || e)));
});

els.btnManual.addEventListener("click", async () => {
  const text = els.manualText.value.trim();
  if (!text || busy) return;
  const engine = els.engine.value;
  const tgtKey = els.tgt.value;
  try {
    els.empty.hidden = true;
    if (engine === "gemini") {
      setStatus("Geminiで翻訳中…");
      const out = await geminiTranslateText(text, tgtKey);
      const run = startRunBlock(els.src.value, tgtKey, null);
      appendPair(run, text, out);
    } else if (engine === "deepl") {
      setStatus("DeepLで翻訳中…");
      const omitSource = els.autoDetect.checked;
      const [out] = await deeplTranslate([text], els.src.value, tgtKey, { omitSource });
      const run = startRunBlock(els.src.value, tgtKey, null);
      appendPair(run, text, out != null ? out : "(訳が返りませんでした)");
    } else {
      setStatus("翻訳中…");
      let srcKey = els.src.value;
      if (els.autoDetect.checked) {
        const k = await detectLangKey(text);
        if (k) srcKey = k;
      }
      await prepareTranslation(LANGS[srcKey].web, LANGS[tgtKey].web);
      const run = startRunBlock(srcKey, tgtKey, null);
      const out = await translateText(text, LANGS[srcKey].web, LANGS[tgtKey].web);
      appendPair(run, text, out);
    }
    setStatus("完了", "ok");
  } catch (e) {
    if (e && e.name === "NotAllowedError") {
      pendingTranslation = {
        segs: [{ text, translation: null, box: null }],
        srcKey: els.src.value, tgtKey, region: null, conf: 0,
      };
      showRetry("翻訳モデルをダウンロードして続行");
      setError("翻訳モデルのダウンロードには操作が必要です。下のボタンを押してください");
    } else {
      setError("翻訳失敗: " + ((e && e.message) || e));
    }
  }
});

/* ================= 初期化 ================= */

(async function init() {
  populateSelects();
  await loadSettings();
  for (const el of [
    els.src, els.tgt, els.engine, els.deeplKey,
    els.geminiKey, els.geminiModel,
    els.vertical, els.autoDetect, els.autoRun, els.best, els.overlayOpt,
  ]) {
    el.addEventListener("change", saveSettings);
  }
  els.engine.addEventListener("change", applyEngineVisibility);
  els.overlayOpt.addEventListener("change", renderOverlay);
  await checkPendingJob();
  if (els.engine.value === "deepl" && deeplKeyValue()) {
    refreshDeeplUsage(true).catch(() => {});
  }
})();
