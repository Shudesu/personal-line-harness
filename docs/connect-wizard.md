# 接続ウィザード（/console/personal）

初めての人が、迷わず最短で個人LINEを接続するための画面です。

## 流れ

| # | 画面 | やること | 自動でやること |
|---|------|----------|----------------|
| 1 | 管理キー | キーを貼り付ける | 貼った瞬間に形式を検査（空白・URL・全角・短すぎ）。`ADMIN_API_KEY` を含む行/JSONごと貼ってもキーだけを取り出す。サーバーで照合し、違えば日本語で理由を出す |
| 2 | 確認 | チェック2つ（確認済みなら1つ）→ ボタン1回 | 注意事項の同意記録・接続の作成・起動・QR発行 |
| 3 | LINEで認証 | スマホでQRを読む／番号を入力 | 3秒ごとの状態確認。有効期限の残り秒を表示。期限切れ・別アカウント・同期停止などを状態ごとに案内 |
| 4 | 完了 | AIに「個人LINEの接続状態を確認して」と話しかける（コピーボタン） | — |

- すでに接続済みなら、キーを貼った時点で4へ進みます。同意済み・接続済みで再認証が必要なときは2のチェックが1つになります。
- `#key=...` をURLに付けて開くと、キーを自動で入力します（フラグメントはサーバーに送られず、読み取り後にアドレス欄から消します）。
- 図解・動画は `public/connect-flow.js` の `GUIDE_MEDIA` に同一オリジンのパスを入れると、入力欄の真横の差し込み口に出ます。

## OAuth（「LINEでログイン」）を第一の選択肢にしない理由

LINE Login のスコープは `profile` / `openid` / `email` のみで、トーク（1対1・グループ）の読み書きに使える権限はありません。個人LINEの会話連携は、LINE公式の個人向けAPIではなくiPad方式のQR認証で行うため、OAuthボタンは置けません。
出典: https://developers.line.biz/en/docs/line-login/overview/ , https://developers.line.biz/en/docs/line-login/integrate-line-login/ （2026-11-29確認）

## 構成

- `apps/worker/public/connect-flow.js` — DOMなしの純ロジック（キー検査、エラー文、状態ごとの案内、手順の進行 `createFlow`）。
- `apps/worker/public/wizard.js` — 描画。`mountWizard(root, {fetcher})`。
- `apps/worker/public/setup.js` — 本番ページの入口（実際の `fetch`）。
- `apps/worker/public/demo.html` / `demo.js` — デモ（`/demo`）。同じウィザードを、ブラウザ内のモックAPIで動かします。実LINE・実APIには接続しません。

## デモ

`npm run dev` → `/demo`。上部のボタンで全18状態（キー未入力／違う／短い、初回、確認済み、QR無効、準備中、QR、確認番号、期限切れ、同期待ち、同期停止、別アカウント、接続無効、接続エラー、サーバー障害、完了、通しで体験）を切り替えられます。

## テスト設計

| 層 | 場所 | 見るもの |
|----|------|----------|
| 単体 | `test/connect-flow.test.ts` | キー検査の全パターン、HTTPエラー→日本語、全フェーズの案内、ログイン後の最初の同期待ちと停止判定 |
| 進行（偽API） | 同上 `createFlow` | 初回：貼る→確認→QRの呼び出し順と回数／同意前は何も送らない／再訪者／接続済みは即完了／キー違い／通信失敗／注意事項の更新／二重操作の無視／ログイン中の割り込み禁止／保存済みセッションの復元を待つ／キー消去後の遅延応答／QR・番号がview modelに残らない |
| Worker | 同上 | 画面が読み込む全モジュールがWorkerから配信される（`run_worker_first`でも404にならない）、CSP維持、`/demo` |
| ブラウザ | `scripts/e2e-wizard.mjs`（任意。Playwright要） | 全シナリオの表示文言、チェック2つ未満でボタン無効、通し体験（貼る→1クリック→QR→番号→完了）、注意事項全文の表示、CSP違反ゼロ |

実行: `npm run check`（上3層）、`PLAYWRIGHT_DIR=<playwrightのあるnode_modules> node scripts/e2e-wizard.mjs [スクショ保存先]`。

## 実機で未検証のこと

実LINEアカウントでのQR認証・番号入力・初回同期は未検証です（デモとモックのみ）。
