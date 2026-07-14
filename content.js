"use strict";

// pixiv / X のページ上で対象画像にホバーすると「翻訳」ボタンを出す
(() => {
  if (window.top !== window) return;

  const IMG_PATTERNS = [
    /^https:\/\/i\.pximg\.net\//,
    /^https:\/\/pbs\.twimg\.com\/(media|card_img|ext_tw_video_thumb)\//,
  ];

  let btn = null;
  let currentImg = null;
  let hideTimer = 0;

  function isTarget(el) {
    if (!(el instanceof HTMLImageElement)) return false;
    const src = el.currentSrc || el.src || "";
    if (!IMG_PATTERNS.some((re) => re.test(src))) return false;
    return el.clientWidth >= 200 && el.clientHeight >= 150;
  }

  // OCR用に最良の解像度のURLを選ぶ
  function bestUrl(img) {
    const src = img.currentSrc || img.src;
    if (src.startsWith("https://i.pximg.net/")) {
      // pixiv作品ページでは親<a>がオリジナル解像度を指す
      const a = img.closest("a");
      if (a && /^https:\/\/i\.pximg\.net\//.test(a.href || "")) return a.href;
      return src;
    }
    if (src.startsWith("https://pbs.twimg.com/")) {
      // Xのサムネイルは name=large に差し替えて高解像度を取得
      try {
        const u = new URL(src);
        if (u.searchParams.has("name")) u.searchParams.set("name", "large");
        return u.toString();
      } catch {
        return src;
      }
    }
    return src;
  }

  function collectHint(img) {
    // X: ツイート本文が画像内テキストの言語ヒントになる
    const article = img && img.closest("article");
    if (article) {
      const tweet = article.querySelector('[data-testid="tweetText"]');
      if (tweet && tweet.innerText) return tweet.innerText.slice(0, 400);
    }
    // pixiv: タイトル + キャプション
    const parts = [];
    const h1 = document.querySelector("h1");
    if (h1 && h1.textContent) parts.push(h1.textContent);
    const cap = document.querySelector("figcaption");
    if (cap && cap.innerText) parts.push(cap.innerText);
    if (!parts.length) parts.push(document.title);
    return parts.join("\n").slice(0, 400);
  }

  function ensureBtn() {
    if (btn) return btn;
    btn = document.createElement("button");
    btn.id = "pxlt-hover-btn";
    btn.type = "button";
    btn.textContent = "🌐 画像内テキストを翻訳";
    btn.addEventListener("pointerenter", () => clearTimeout(hideTimer));
    btn.addEventListener("pointerleave", scheduleHide);
    btn.addEventListener("click", onClick, true);
    (document.body || document.documentElement).appendChild(btn);
    return btn;
  }

  function showFor(img) {
    currentImg = img;
    const b = ensureBtn();
    b.style.display = "block";
    const r = img.getBoundingClientRect();
    const w = b.offsetWidth;
    const left = Math.min(window.innerWidth - w - 8, Math.max(8, r.right - w - 10));
    const top = Math.min(window.innerHeight - 40, Math.max(8, r.top + 10));
    b.style.left = Math.round(left) + "px";
    b.style.top = Math.round(top) + "px";
  }

  function hide() {
    if (btn) btn.style.display = "none";
    currentImg = null;
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, 400);
  }

  function onClick(e) {
    e.preventDefault();
    e.stopPropagation();
    const img = currentImg;
    if (!img) return;
    try {
      chrome.runtime.sendMessage({
        type: "pxlt-translate",
        imageUrl: bestUrl(img),
        hintText: collectHint(img),
      });
      const old = btn.textContent;
      btn.textContent = "⏳ サイドパネルで処理中…";
      setTimeout(() => {
        if (btn) btn.textContent = old;
      }, 1500);
    } catch {
      alert("拡張機能が再読み込みされました。ページを更新してからもう一度お試しください。");
    }
  }

  document.addEventListener(
    "pointerover",
    (e) => {
      const el = e.target;
      if (isTarget(el)) {
        clearTimeout(hideTimer);
        showFor(el);
      } else if (btn && el !== btn && !btn.contains(el)) {
        scheduleHide();
      }
    },
    true
  );

  window.addEventListener("scroll", hide, { passive: true, capture: true });
})();
