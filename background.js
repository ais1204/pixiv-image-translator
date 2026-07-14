"use strict";

const MENU_ID = "pxlt-translate-image";

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "この画像内のテキストを翻訳",
      contexts: ["image"],
      targetUrlPatterns: [
        "https://i.pximg.net/*",
        "https://pbs.twimg.com/*",
      ],
    });
  });
});

// ジョブは storage.session に置く。パネルが未起動でも、開いた瞬間に拾える。
function startJob(job, tabId) {
  chrome.storage.session.set({ pendingJob: { ...job, ts: Date.now() } }).catch(() => {});
  if (typeof tabId === "number") {
    // sidePanel.open はユーザー操作の文脈でしか呼べないため、リスナー内で同期的に呼ぶ
    chrome.sidePanel.open({ tabId }).catch(() => {
      // 開けなかった場合もジョブは storage に残るので、
      // ユーザーがツールバーのアイコンでパネルを開けばそのまま処理される
    });
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_ID && info.srcUrl) {
    startJob({ imageUrl: info.srcUrl, hintText: "" }, tab && tab.id);
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === "pxlt-translate" && msg.imageUrl) {
    startJob(
      { imageUrl: msg.imageUrl, hintText: msg.hintText || "" },
      sender.tab && sender.tab.id
    );
  }
  return false;
});
