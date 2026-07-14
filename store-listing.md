# Chrome ウェブストア掲載用テキスト（下書き）

Chrome Developer Dashboard の各入力欄にそのまま貼り付けて使えるようにまとめた下書きです。

## 拡張機能名

```
Pixiv / X Image Translator
```

## 概要（Summary、132文字以内）

```
pixiv・Xのイラストや漫画の文字を読み取り、日中韓英で翻訳。吹き出しに訳を重ねて画像保存も可能。DeepL/Geminiにも対応。
```

## 詳細説明（Description）

```
pixivやX（Twitter）で見かけた中国語・韓国語・英語のイラスト、その場で読めたら…という思いから作った翻訳拡張機能です。

■ できること
・イラストや漫画のコマにマウスを乗せるだけで翻訳ボタンが出現
・画像を右クリックしても翻訳可能
・吹き出し部分だけをドラッグ選択して高精度翻訳
・日本語・中国語(簡体/繁体)・韓国語・英語の相互翻訳
・訳文を吹き出しの位置に重ねて表示（背景色は自動で馴染ませ）
・訳を合成した画像をPNGで保存

■ 翻訳エンジンを3種類から選択
・Chrome内蔵翻訳（無料・完全ローカル処理、プライバシー重視）
・DeepL API（無料枠あり、高品質なテキスト翻訳）
・Gemini API（画像をそのまま解析。縦書き・手描き文字・効果音にも対応。吹き出し位置も取得して最も正確に重ね表示）

■ プライバシー
・OCR処理は常に端末内で完結
・APIキーはこのブラウザ内にのみ保存（開発者のサーバーには一切送信されません）
・DeepL/Geminiを使う場合のみ、選択したエンジンの提供元に処理データが送信されます

対応サイト: pixiv, X (Twitter)
```

## カテゴリ

```
生産性 (Productivity) または 翻訳 (Translation) ※ダッシュボードの選択肢に応じて調整
```

## シングルパーパス（単一目的）の説明

Chromeウェブストアの審査では「この拡張機能は何をするものか」を1文で明確に説明する必要があります。

```
pixivやXに投稿された画像内の外国語テキストを検出し、ユーザーが選択した翻訳エンジンで日本語などに翻訳して表示・画像化する。
```

## 権限の正当化（Permission justification）

ダッシュボードの「権限の正当化」欄にそれぞれ入力してください。

| 権限 | 正当化テキスト |
|---|---|
| storage | 言語設定・翻訳エンジンの選択・APIキーをユーザーのブラウザ内にのみ保存するために使用します。 |
| sidePanel | 翻訳結果（原文と訳文）を表示するためのUIをサイドパネルとして提供します。 |
| contextMenus | 画像を右クリックした際に「この画像内のテキストを翻訳」メニュー項目を追加するために使用します。 |
| declarativeNetRequest | pixiv（i.pximg.net）から画像を取得する際、Refererヘッダーが無いと403エラーになるため、このホストへのリクエストにのみRefererを付与します。通信内容の閲覧や改変は行いません。 |
| Host permission: i.pximg.net, pbs.twimg.com | ユーザーが翻訳を指示した画像を取得するために必要です。 |
| Host permission: tessdata.projectnaptha.com | オフラインOCRエンジン（Tesseract.js）の言語モデルファイルをダウンロードするために必要です。 |
| Host permission: api.deepl.com, api-free.deepl.com | ユーザーがDeepLエンジンを選択した場合に、翻訳リクエストを送信するために必要です。 |
| Host permission: generativelanguage.googleapis.com | ユーザーがGeminiエンジンを選択した場合に、画像解析・翻訳リクエストを送信するために必要です。 |

## プライバシーポリシーURL

GitHubにpushした後、`PRIVACY.md` の raw URL（例: `https://raw.githubusercontent.com/<user>/<repo>/main/PRIVACY.md`）か、
GitHub Pagesで公開したURLをダッシュボードの「プライバシーポリシー」欄に入力してください。

## スクリーンショット・プロモーション画像（要手動作成）

Chromeウェブストアでは以下の画像が必要です。実際に拡張機能を動かして撮影する必要があるため、こちらはご自身でご用意ください：

- スクリーンショット: 1280×800 または 640×400（最大5枚）
  - 例1: pixiv/Xでホバーボタンが出ている様子
  - 例2: サイドパネルで翻訳結果（原文＋訳）が並んでいる様子
  - 例3: 「画像に訳を重ねる」で吹き出しに訳が乗っている様子
  - 例4: エンジン選択（Chrome内蔵/DeepL/Gemini）の様子
  - 例5: 保存した翻訳画像（PNG）
- 小さいプロモーションタイル: 440×280（任意）
- マーキープロモーション画像: 1400×560（任意、特集掲載用）

## 公開前チェックリスト

- [ ] Google Developer Dashboardの登録（初回$5の登録料）
- [ ] `PRIVACY.md` をGitHubにpushしてURLを取得
- [ ] スクリーンショットを撮影
- [ ] `manifest.json` の `version`（現在 **0.5.0**）がGitHub側のタグ/リリースと一致しているか確認
- [ ] ZIPパッケージ（`.git`, `README.md` 等の開発用ファイルを含まない）を作成してアップロード
      - `git archive` で実行必須ファイルのみ抽出する例（`dist/` は `.gitignore` 対象）:
        ```
        git archive --format=zip -o dist/pixiv-image-translator-v0.5.0.zip HEAD -- \
          manifest.json rules.json background.js content.js content.css \
          sidepanel.html sidepanel.css sidepanel.js icons vendor
        ```
