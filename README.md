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

## 開発

```bash
npm ci
npm run dev          # http://localhost:5173/nirvana/
npm run typecheck
npm test             # unit + worker
npm run build        # dist/ に 5 言語のページを出力
npm run test:e2e     # build 後に実行（preview サーバーを自動起動）
```

画像（アイコン、OGP、PWA スクリーンショット）は `npm run assets`、
スクリーンショットは `npm run build && npm run preview` の後に `node scripts/gen-assets.mjs screenshots` で再生成します。

## デプロイ

### GitHub Pages

`.github/workflows/deploy.yml` が型チェック・テスト・ビルド・E2E のあと `dist/` を公開します。
リポジトリの Settings → Pages → Source を **GitHub Actions** にしてください。

### 同期 API（Cloudflare Worker）

```bash
cd worker
npm ci
npx wrangler d1 migrations apply nirvana --remote
npx wrangler secret put SESSION_SECRET   # ランダムな 32 文字以上
npx wrangler deploy
```

`wrangler.toml` の `ALLOWED_ORIGINS` に許可するオリジン、`GOOGLE_CLIENT_ID` に OAuth クライアント ID を設定します。

### Google ログイン

Google Cloud Console の OAuth クライアントで、承認済みの JavaScript 生成元に次を追加してください。

- `https://github30.github.io`
- ローカルで試す場合: `http://localhost` と `http://localhost:4173`

## プライバシー

記録は端末内に保存されます。ログインした場合だけ、同期のために Cloudflare（D1）へ保存します。
サーバーに保存するのは Google アカウント ID と記録のみで、名前・メールアドレス・写真は保存しません。
設定画面の「クラウドのデータを削除」でサーバー上のデータをすべて削除できます。

## ライセンス

国旗アイコン: [flag-icons](https://github.com/lipis/flag-icons)（MIT, `public/flags/LICENSE.txt`）
