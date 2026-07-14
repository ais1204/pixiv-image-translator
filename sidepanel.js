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

// OCRの言語データ（初回のみDL、以後はIndexedDBにキャッシュされる）
const LANG_PATH = "https://tessdata.projectnaptha.com/4.0.0_fast";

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
  status: $("#status"), progress: $("#progress"), bar: $("#progress-bar"),
  previewWrap: $("#preview-wrap"), canvas: $("#preview-canvas"),
  stage: $("#canvas-stage"), selBox: $("#sel-box"),
  btnFull: $("#btn-full"), btnCancel: $("#btn-cancel"),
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
let lastRegion = null;       // 直前のOCR範囲（やり直しに使う）
let pendingTranslation = null; // OCR済みだが翻訳が未完了のときの退避 { segments, srcKey, tgtKey, conf }

let worker = null;
let workerLangs = "";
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
  els.canvas.getContext("2d").drawImage(bmp, 0, 0, w, h);

  // 全体OCR用の縮小グレースケールコピー（速度優先）
  const MAX2 = 1800;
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

async function getWorker(langs) {
  if (worker && workerLangs === langs) return worker;
  if (worker) {
    try { await worker.terminate(); } catch {}
    worker = null;
    workerLangs = "";
  }
  setStatus(`OCRモデルを準備中 (${langs})… 初回は数MBダウンロードします`);
  const w = await Tesseract.createWorker(langs, 1, {
    workerPath: chrome.runtime.getURL("vendor/tesseract/worker.min.js"),
    corePath: chrome.runtime.getURL("vendor/tesseract/core"),
    langPath: LANG_PATH,
    workerBlobURL: false, // 拡張機能のCSPでは blob: worker が使えないため必須
    logger: (m) => {
      if (m.status === "recognizing text") {
        showBar(true);
        setBar(m.progress);
      }
    },
  });
  worker = w;
  workerLangs = langs;
  return w;
}

function makeOcrInput(region) {
  if (!region) return wholeOcrCanvas;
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
  return c;
}

function cleanSegments(raw, srcKey) {
  const cjk = srcKey !== "en";
  const segs = [];
  for (const para of String(raw).split(/\n{2,}/)) {
    const lines = para
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      // OCRがCJK文字間に入れてしまう余計な空白を除去
      .map((s) => (cjk ? s.replace(/(?<=[^\x00-\x7F])[ \t]+(?=[^\x00-\x7F])/g, "") : s));
    if (!lines.length) continue;
    let joined = lines.join(cjk ? "" : " ").replace(/\s{2,}/g, " ").trim();
    // 記号だけのゴミ行を捨てる
    const letters = joined.replace(/[\s\p{P}\p{S}]/gu, "");
    if (letters.length >= 2) segs.push(joined);
  }
  return segs;
}

/* ================= 翻訳: DeepL API ================= */

function deeplKeyValue() {
  return (els.deeplKey.value || "").trim();
}

function deeplBase(key) {
  // Freeプランのキーは ":fx" で終わる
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

// 画像 → [{original, translation}]
async function geminiVision(region, srcKey, tgtKey) {
  const tgtLabel = LANGS[tgtKey].label;
  const srcLabel = LANGS[srcKey] ? LANGS[srcKey].label : "自動判定";
  const prompt =
`あなたはマンガ・イラスト・SNS画像の翻訳者です。この画像に写っている文字（縦書き・手書き・装飾フォント・効果音も含む）をすべて読み取り、${tgtLabel}に翻訳してください。
ルール:
- 吹き出しやテキストブロックごとに1セグメントに分割し、自然な読み順（右上→左下など）で並べる。
- 話者の口調・ニュアンス・感情を反映した自然な${tgtLabel}にする。
- original には読み取った原文、translation には${tgtLabel}訳を入れる。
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
    .map((s) => ({ original: String(s.original || ""), translation: String(s.translation || "") }));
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

// Gemini: 画像を直接投げてOCR+翻訳を一括で行う（Tesseract不要）
async function runVisionPipeline(region) {
  const srcKey = els.src.value;
  const tgtKey = els.tgt.value;
  try {
    setStatus("Geminiで画像を解析・翻訳中…");
    showBar(true);
    setBar(0.3);
    const segments = await geminiVision(region, srcKey, tgtKey);
    showBar(false);
    if (cancelRequested) { setStatus("中止しました"); return; }
    if (!segments.length) {
      setError("テキストを検出できませんでした。範囲を選択して再試行するか、別の画像でお試しください");
      return;
    }
    const run = startRunBlock(srcKey, tgtKey, region);
    for (const s of segments) appendPair(run, s.original, s.translation);
    setStatus(`完了 — Geminiが ${segments.length} 件を翻訳`, "ok");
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
  // （ユーザー操作の直後なのでDL許可が通りやすい）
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
    setStatus("文字を認識中…");
    showBar(true);
    const { data } = await w.recognize(input);
    showBar(false);

    const segments = cleanSegments(data.text || "", srcKey);
    if (!segments.length) {
      setError("テキストを検出できませんでした。吹き出し部分だけをドラッグ選択すると精度が上がります");
      return;
    }

    maybeSuggestLanguage(segments.join("\n"), srcKey);

    // 翻訳フェーズに入る前に退避しておく（失敗しても再試行できる）
    pendingTranslation = { segments, srcKey, tgtKey, conf: data.confidence };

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

    await renderTranslation(segments, srcKey, tgtKey, data.confidence, region);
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

async function renderTranslation(segments, srcKey, tgtKey, conf, region) {
  const engine = els.engine.value;
  setStatus(engine === "deepl" ? "DeepLで翻訳中…" : "翻訳中…");

  if (engine === "deepl") {
    // 全セグメントを1リクエストにまとめる（無料枠・レイテンシ節約）
    const outs = await deeplTranslate(segments, srcKey, tgtKey);
    const run = startRunBlock(srcKey, tgtKey, region);
    segments.forEach((seg, i) => {
      appendPair(run, seg, outs[i] != null ? outs[i] : "(訳が返りませんでした)");
    });
  } else {
    const run = startRunBlock(srcKey, tgtKey, region);
    for (const seg of segments) {
      let out;
      try {
        out = await translateText(seg, LANGS[srcKey].web, LANGS[tgtKey].web);
      } catch (e) {
        out = "(翻訳失敗: " + ((e && e.message) || e) + ")";
      }
      appendPair(run, seg, out);
    }
  }

  const c = Math.round(conf || 0);
  setStatus(
    `完了 — OCR信頼度 ${c}%` +
      (c < 55 ? "（低め：範囲選択や「縦書き」切替を試してみてください）" : ""),
    "ok"
  );
  pendingTranslation = null;
}

/* ================= 結果表示 ================= */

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

els.btnCancel.addEventListener("click", async () => {
  cancelRequested = true;
  if (visionAbort) { try { visionAbort.abort(); } catch {} }
  if (worker) {
    try { await worker.terminate(); } catch {}
    worker = null;
    workerLangs = "";
  }
});

els.btnDlRetry.addEventListener("click", async () => {
  if (!pendingTranslation) {
    hideRetry();
    return;
  }
  hideRetry();
  const { segments, srcKey, tgtKey, conf } = pendingTranslation;
  try {
    if (els.engine.value === "chrome") {
      await prepareTranslation(LANGS[srcKey].web, LANGS[tgtKey].web);
    }
    await renderTranslation(segments, srcKey, tgtKey, conf, lastRegion);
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
      // 自動判定ONならsource省略でDeepLの言語検出に任せる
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
      pendingTranslation = { segments: [text], srcKey: els.src.value, tgtKey, conf: 0 };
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
    els.vertical, els.autoDetect, els.autoRun,
  ]) {
    el.addEventListener("change", saveSettings);
  }
  els.engine.addEventListener("change", applyEngineVisibility);
  await checkPendingJob();
  if (els.engine.value === "deepl" && deeplKeyValue()) {
    refreshDeeplUsage(true).catch(() => {});
  }
})();
