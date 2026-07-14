# Changelog

## v0.3.0

- Gemini API（画像ごと翻訳）エンジンを追加。OCR不要で縦書き・手描き文字・装飾フォントに対応
- エンジン切替UIを3択（Chrome内蔵 / DeepL / Gemini）に拡張
- Gemini接続テストボタンを追加

## v0.2.0

- DeepL API連携を追加（無料枠 月50万字、使用量表示、接続テスト）
- X（Twitter, x.com / twitter.com）の画像に対応
- pbs.twimg.com の画像を `name=large` に昇格して高解像度で取得

## v0.1.0

- 初回リリース：pixiv画像内テキストの翻訳（Tesseract.js OCR + Chrome内蔵 Translator API）
- 日本語・中国語(簡体/繁体)・韓国語・英語の相互翻訳
- ホバーボタン・右クリックメニュー・サイドパネルUI
- 範囲ドラッグ選択OCR、縦書き対応、言語自動判定
