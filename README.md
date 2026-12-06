# 涅槃 Nirvana

八正道と日々の習慣を振り返るチェックリスト PWA。
<https://github30.github.io/nirvana/>（日本語） · [English](https://github30.github.io/nirvana/en/) · [简体中文](https://github30.github.io/nirvana/zh/) · [한국어](https://github30.github.io/nirvana/ko/) · [Tiếng Việt](https://github30.github.io/nirvana/vi/)

- 毎日のチェックと振り返り（カレンダー、連続記録、平均達成率、項目別の達成率）
- 項目の追加・編集・削除（元に戻す）・並び替え（ドラッグ / ↑↓キー）
- ログインなしでも使えるローカルファースト。Google One Tap でログインすると端末間で同期
- フルスクリーン PWA（オフライン対応、ホーム画面に追加）
- ライト / ダーク / システム連動、5 言語（国旗つきの言語メニュー）
- 言語ごとに事前レンダリングしたページ、OGP、JSON-LD、hreflang、sitemap、`llms.txt`
- AI エージェント向けの [WebMCP](https://developer.chrome.com/docs/ai/webmcp) ツール（対応ブラウザで `get_checklist` / `set_item_checked` / `add_item` / `rename_item` / `delete_item` / `get_stats` を登録）

## 構成

| 部分 | 中身 |
| --- | --- |
| `src/` | Preact + TypeScript（Vite）。`lib/` にデータモデル・同期、`components/` に UI |
| `src/ssg/`, `scripts/prerender.mjs` | 言語ごとの静的ページ、マニフェスト、sitemap、robots、llms.txt、Service Worker を生成 |
| `worker/` | 同期 API（Cloudflare Workers + D1）。Google ID トークンを検証し、Google アカウント ID（`sub`）だけを保存 |
| `tests/unit`, `worker/test` | Vitest（データモデル、LWW、同期エンジン ⇄ Worker の結合テスト） |
| `tests/e2e` | Playwright + axe（操作、アクセシビリティ、2 端末のログイン・同期、Chromium の WebMCP 実装でのツール呼び出し） |

### データと同期

記録はすべてキー / 値（`o` 並び順、`i:<id>` 項目、`c:<日付>:<id>` チェック、`n:<日付>` その日の項目数）で、
キーごとに最終更新時刻の新しいほうが勝ちます（last-writer-wins、同時刻は値の比較で決定）。
ブラウザの localStorage に保存し、ログイン中は変更分だけを Worker と送受信します（`(rev, key)` カーソル）。

- 端末の時計がずれていても同期できるよう、サーバー時刻との差を覚えて編集の時刻に使います。
  サーバーは 24 時間より先の時刻を受け付けず、端末は拒否された分をサーバー時刻で付け直して送り直します。
- 「クラウドのデータを削除」の後に作り直されたアカウントは `epoch` で見分け、古いカーソルの端末は最初から取り直します。
- 新しい項目は並び順 `o` に書き込まない（項目 ID が作成時刻順）ので、別の端末での並べ替えを打ち消しません。

#### 利用量の上限（Cloudflare 無料枠の保護）

D1 の無料枠（1 日あたり書き込み 10 万行・読み取り 500 万行、容量 500 MB）を 1 つのアカウントで使い切れないよう、
アカウントごとに上限があります（`worker/src/db.ts`）。

| 上限 | 値 |
| --- | --- |
| 1 日（UTC）の書き込み | 10,000 行（項目 1 件 = 本体と索引の 2 行。実際に変わる行だけを数える。アカウントの作成も含む） |
| 1 日（UTC）の読み取り | 200,000 行 |
| 保存できる件数 / 容量 | 50,000 件 / 8 MB |
| リクエスト | 1 分あたり 60 回（同期はアカウントごと、ログインは IP とアカウントごと） |

書き込みの上限を超えた変更は端末に残り、翌日（UTC 0 時）に続きを送ります。その間も受信は続き、設定画面には「上限に達した」と再開の時刻を表示します。
保存できる件数・容量を超えた新しい記録は端末にだけ保存し（設定画面に表示）、1 日ごとに送り直します。

書き込みの上限とは別に数えるものが 3 つあり、1 アカウントの 1 日の書き込みは最大でおよそ 20,000 行です。

- 受信の記録：読み取りのあるリクエストは 1 行書き込みます。1 回あたり 52 行以上の読み取りとして数えるので、読み取りの上限から 1 日最大 3,847 行です。
- ログアウト：書き込みの上限をさらに 1,000 行超えるまで受け付けます（ほかの書き込みはこの枠を使いません）。
- 「クラウドのデータを削除」：その場で消すのは 2,500 件（5,000 行）までで、残りは 1 時間ごとのジョブがすべてのアカウント合わせて 1 回 500 件（1 日最大 24,000 行）ずつ消します。同じアカウントの削除を同時に何度送っても、消して数えるのは 1 回分だけです。

「クラウドのデータを削除」でアカウントを作り直しても、その日の利用量（削除と作成の分を含む）は引き継がれ、書き込みの上限に達した日は翌日まで作り直せません（下の「プライバシー」）。
多数の Google アカウントを使った攻撃までは防げないため、利用者が増えたら有料プランや Turnstile などを検討してください。

## 開発

```bash
npm ci
npm run dev          # http://localhost:5173/nirvana/
npm run typecheck
npm test             # unit + worker
npm run build        # dist/ に 5 言語のページを出力
npm run test:e2e     # build 後に実行（preview サーバーを自動起動）
```

ローカルの同期 API で試す場合は、開発用の OAuth クライアントを別に作り（本番のクライアントには本番のオリジンだけを登録）、
`worker/.dev.vars.example` を `worker/.dev.vars` にコピーして値を入れてから次を実行します。

```bash
(cd worker && npx wrangler dev)   # http://localhost:8787
VITE_API_BASE=http://localhost:8787 VITE_GOOGLE_CLIENT_ID=<開発用クライアント ID> npm run dev
```

画像（アイコン、OGP、PWA スクリーンショット）は `npm run assets`、
スクリーンショットは `npm run build && npm run preview` の後に `node scripts/gen-assets.mjs screenshots` で再生成します。

## デプロイ

### GitHub Pages

`.github/workflows/deploy.yml` が型チェック・テスト・ビルド・E2E のあと `dist/` を公開します。
公開するのはデフォルトブランチだけで、ほかのブランチはテストのみです。
リポジトリの Settings → Pages → Source を **GitHub Actions** にし、
Settings → Environments → `github-pages` の Deployment branches もデフォルトブランチだけに制限してください
（ワークフローの条件はブランチ側で書き換えられますが、環境の制限は書き換えられません）。

### 同期 API（Cloudflare Worker）

```bash
cd worker
npm ci
npx wrangler d1 migrations apply nirvana --remote
npx wrangler secret put SESSION_SECRET   # 初回のみ。ランダムな 32 文字以上
npx wrangler deploy
```

マイグレーションと `deploy` は続けて実行してください。
0005 からは、どちらを先に実行しても、その間に届いた同期と削除はエラーになるだけで何も書き込みません（端末は変更を残したまま、あとで送り直します）。
0005 を適用した後に `wrangler rollback` で前の Worker に戻した場合も同じです。
0004 を適用してから新しい Worker が動き出すまでの間に古い Worker が書き込んだもの（所有者のないアカウント、Google アカウント ID の下の記録、削除の後に残った記録）は 0005 が直します。

`wrangler.toml` の `ALLOWED_ORIGINS` に許可するオリジン（本番のみ）、`GOOGLE_CLIENT_ID` に OAuth クライアント ID を設定します。
1 時間ごとのジョブ（Cron Trigger、`wrangler.toml` の `[triggers]`）が、削除されたアカウントの残りの記録、前日までの利用量、期限の切れたログアウトの記録を消します。

### Google ログイン

Google Cloud Console の OAuth クライアントで、承認済みの JavaScript 生成元に次を追加してください。

- `https://github30.github.io`

ローカル（`http://localhost:5173` など）は開発用の別クライアントに登録してください。

### 同じオリジンの別ページについて

`*.github.io` では、同じアカウントのすべてのリポジトリのページが 1 つのオリジン（`https://github30.github.io`）を共有します。
同じオリジンの別のページは localStorage（記録とログイン情報）を読み書きできます。
Service Worker はキャッシュ済みのファイルをビルド時の SHA-256 と照合し、書き換えられたものは使いません。
一致したファイルもビルド時のステータスと Content-Type で返し（一緒に保存されたヘッダーは使いません）、
消されたものはネットワークから届いたときにビルドと一致すれば保存し直します。
それでも記録とログイン情報は守れないため、本番では独自ドメイン（または専用の Pages アカウント）での公開をおすすめします。

## プライバシー

記録は端末内に保存されます。ログインした場合だけ、同期のために Cloudflare（D1）へ保存します。
サーバーに保存するのは Google アカウント ID と記録のみで、名前・メールアドレス・写真は保存しません。
記録はアカウントごとのランダムな ID（`kv.owner`）の下に保存し、記録そのものには Google アカウント ID を含めません。
設定画面の「クラウドのデータを削除」でサーバー上のデータをすべて削除できます。削除はすぐに反映され、どの端末からも読めなくなります。
記録は 2,500 件まではその場で消え、それより多い分は 1 時間ごとのジョブが、削除の古い順に、すべてのアカウント合わせて 1 時間に 500 件ずつ消します（ほかの削除が待っていなければ 5 万件で 4 日ほど、待っていればその分遅れます）。
ただし削除した日（UTC）が終わるまで、その日の利用量だけを、アカウント ID をそのまま含まない値（セッション用の秘密鍵による HMAC）で残します。
削除の直後に作り直して上限を回避できないようにするためで、日付が変わった後、1 時間以内に消えます。
ログアウトするとそのセッションはサーバー側でも無効になります（通信できなかったときは、次にオンラインになったときに送り直します）。
セッションの期限は 30 日で、使っている間は自動で延びますが、ログインから 90 日で切れます。
無効にしたセッションの記録（ランダムな ID と期限のみ）は、そのセッションのトークンがすべて切れるまで（最長 90 日）残し、その後 1 時間以内に消えます。

## ライセンス

国旗アイコン: [flag-icons](https://github.com/lipis/flag-icons)（MIT, `public/flags/LICENSE.txt`）
