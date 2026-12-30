# テスト方針

## 完了の定義

機能を1つ作ったら、以下が揃って初めて「完了」とする。

1. 実装
2. その機能のロジックに対するUT
3. ハッピーパス1本のE2E

## UT（Vitest）

- 対象: Server Actions（`actions.ts`）と `src/lib/` 配下のロジック。コンポーネントのUTは書かない（ROIが低いため、E2Eで実際の描画・挙動を確認する方針）。
- Prisma・Firebase Admin は必ずモックする。実DB・実ネットワークに触らない。
- ファイルはテスト対象と同じディレクトリに `*.test.ts` として co-locate する。
- `vi.mock(...)` は各テストファイルの先頭で直接呼ぶこと。`vitest.setup.ts` などの共有セットアップファイルで登録しても、テストファイルが静的importする時点のモジュール解決には間に合わず、モックが効かない（詳しくは `vitest.setup.ts` のコメント参照）。
- 実行: `npm test`（一度だけ） / `npm run test:watch`（ウォッチ）

## E2E（Playwright）

E2Eは2階層で運用する。

1. **機能ごとのハッピーパス**（`e2e/*.spec.ts`）: 機能を1つ作るたびに1本書く。「ユーザーが実際に辿る一番典型的な流れ」だけを書き、エッジケースの網羅はUT側の責務とする。「完了の定義」に含まれるのはこちら。
2. **シナリオテスト**（`e2e/scenarios/*.spec.ts`）: 複数機能をまたぐ業務フロー（例: 応募者登録→選考ステージ進行→内定→LINE通知）を通しで検証する。機能を1つ作るたびには**書かない**。関連する一連の機能が揃ったタイミングで、そのフロー全体を検証するテストを1本追加する。ステップ数が多く壊れやすいテストになりやすいため、本当に重要な業務フローに絞る。詳細は `e2e/scenarios/README.md` 参照。

どちらも同じ `playwright.config.ts` / `e2e/global-setup.ts` を共用し、ファイルの置き場所だけが違う。
- **認証**: 本物のGoogleログイン画面はPlaywrightで自動操作しない（不安定・非推奨）。代わりにFirebase Auth Emulatorを使い、`e2e/global-setup.ts` が
  1. テスト用StaffをDBに直接作成
  2. Admin SDKでカスタムトークンを発行
  3. エミュレータのREST APIでIDトークンに交換
  4. 本番と同じ `/api/auth/session` にPOSTしてセッションCookieを発行
  という手順でログイン済み状態を作る。バイパスするのは「Googleの画面」だけで、アプリ側の認証ロジック自体は本番同様にテストされる。
- **DB**: 本番のCloud SQLは絶対に使わない。`e2e/docker-compose.yml` でローカルPostgresを都度起動し、マイグレーション+シードを流してから実行する。
  - 接続先は `e2e/database-url.ts` に固定している。シェルや `.env` の `DATABASE_URL` は使わない（seed が開発用・本番の DB に書き込まないため）。別の使い捨ての DB で動かすときだけ `E2E_DATABASE_URL` で差し替える。
- 実行: `npm run test:e2e`（Docker起動 → マイグレーション → Firebase Emulator起動 → Playwright実行（1 本ずつ。同時に動かすとカンバンのドラッグなどが不安定になる） → Docker停止、まで一括）

### 実行環境について

- `firebase-tools` 16 は Node 22.12 以上で動く（依存の superstatic 12 が `^22.12.0 || 24 || 26` を要求する）。
- Firebase Emulator は Java 25 以上が要る（firebase-tools 16 から。古い Java では起動しない）。macOS では `brew install openjdk@25` で入れ、E2E を動かすシェルで `PATH="$(brew --prefix openjdk@25)/bin:$PATH" npm run test:e2e` のように Java 25 を先に見つかるようにする。
- E2E と手元の開発の DB は、pg_bigm（本番の Cloud SQL と同じ部分一致の索引の拡張、ADR-0002）を足したイメージを `e2e/postgres.Dockerfile` から作る。初回はビルドに数分かかり、ソースを取るためにネットワークが要る。pg_bigm の版を変えるときは、Dockerfile の版とチェックサムを一緒に変える（上げるときは pg_bigm のリリースノートを確かめる）。
- `npx prisma dev` の使い捨ての DB には pg_bigm が入らず、マイグレーションが通らないので、E2E には使えない。Docker を使う。
- Prisma 7 は `.env` を自動で読まず、クライアントの生成も自動ではない。`npm ci` のあとや `prisma/schema.prisma` を変えたあとは、`DATABASE_URL` を設定して `npx prisma generate` を実行する（`npm run test:e2e` は前処理で生成する）。

## CI（GitHub Actions）

- `CI`（`.github/workflows/ci.yml`）: develop・main 宛ての PR ごとに、`apps/web` の型チェック・lint・単体テストと、`apps/rpa-worker` のビルド・単体テストを流す
- `E2E`（`.github/workflows/e2e.yml`）: develop・main 宛ての PR で、手元と同じ `npm run test:e2e`（Docker の PostgreSQL・Firebase のエミュレーター・Playwright を 1 本ずつ）を流す。落ちたときはトレースなどを Actions の成果物に 7 日残す
- どちらも md・`docs/`・ルートの HTML・`poc/` だけの変更では流さない。同じ PR で新しい実行が始まると古い実行を止める
- E2E で押さえている業務の流れは `docs/e2e-coverage.md`
- 必須のチェック（通らないとマージできない）にするのは、ワークフローが安定してから（kanshi に知らせる）。文書だけの PR ではワークフローが起動せず結果が届かないので、必須にするときは paths-ignore をやめてジョブの中で変更を見て飛ばす形に変える

## 今後の課題（未着手）

- カバレッジ閾値は設けていない。まずは「ロジックにUT、画面にE2E」が揃っているかをレビューで見る。
