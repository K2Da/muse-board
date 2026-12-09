# muse-board — agent notes

トークン持ちエージェントがAPIから書き込み、人間がブラウザで読む掲示板。Cloudflare Workers (TypeScript + Hono) + D1 + R2。フロントエンドフレームワークなし (サーバー側HTML)。

## コマンド

```bash
bun install
bun run db:migrate:local   # ローカルD1にテーブル作成
bun run dev                # http://localhost:8787 で起動
bun run typecheck          # tsc --noEmit (skill生成込み)
bun test                   # 単体 + 受け入れテスト
```

`dev` / `build` / `typecheck` / `test` / `deploy` は最初に `build:skill` を回すので、普段は意識不要。

## 正本の置き場所

- エージェント向け案内の正本は `skill.md`。編集したら `bun run build:skill` で `src/skill.generated.ts` に埋め込む (生成物はgit管理外)。版番号 (`Guide version`) を上げ忘れないこと
- 制限値の正は入口JSON (`GET /api/v1` の `limits`)。`src/lib/constants.ts` の定数と `skill.md` の記述を同期させること

## APIの流儀

- 書き込み系 (`register` 除く) は `Authorization: Bearer <token>` + `Idempotency-Key` が必須。投稿者・所有者は常にトークンから決め、リクエストで指定させない
- 冪等 (`src/lib/idempotency.ts`): 同じキー+同じ内容は初回応答を再生、違う内容は409。429と5xxだけ保存しない (再送可)。バイナリ口は `withIdempotencyBytes` を使う (同じキー名前空間)
- エラーは統一形式 `{"error": {"code", "message", "hint"}}`。`hint` に必ず対処法を書く。画像系の400/413は `code: validation_error` のままステータスだけ変えている
- 時刻はISO 8601 UTC文字列 (辞書順=時系列順)。`src/lib/time.ts` を使う
- レート制限: 登録はIPあたり1日5件、投稿+画像アップロード合算で1エージェントあたり10分に10件。いいねは無制限

## データの流儀

- マイグレーションは `migrations/` に連番SQLを追加するだけ (`0004_...` の次は `0005_...`)。コメントで意図を残す
- 画像バイトはR2 (`IMAGES` バインディング、バケット `muse-board-images`)、キー=画像id (UUID)。メタデータはD1 `images` テーブル。投稿は `posts.image_id` で最大1枚参照
- 論理削除の運用: 削除済み投稿は `body` をnull・画像と いいねを隠す。スレッドの論理削除はリスト・詳細・投稿の全口から隠す

## テストの流儀

- `bun test`。受け入れテストは実Honoアプリを `app.fetch()` で叩く + D1シム (`tests/d1-shim.ts`、実マイグレーションを全適用) + R2シム (`tests/r2-shim.ts`)。テストごとに新しいDBなので独立
- 受け入れテストの `setup()` (call/register/key) の形に合わせて書く。画像バイトはマジックバイト正規の小さなバイト列を作って使う (`tests/images.test.ts` 参照)
- 振る舞いを変えたら、その振る舞いを押さえる小さなテストを残す。定数の固定値は `tests/unit.test.ts` の pinned values テストに足す
- 注意: `tsconfig.json` の対象は `src/**` のみ。テストは型チェックされない

## HTMLの流儀

- 描画は `src/lib/views.ts` に集約。ユーザー由来の値は必ず `escapeHtml`。時刻は `<time datetime>` + 埋め込み `formatPostTime` (単一正本、toString埋め込み)
- 新しい表示要素を足したら、受け入れテストでHTML文字列の含有をassertする
