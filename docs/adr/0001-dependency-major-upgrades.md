# ADR-0001: 依存パッケージのメジャー版の更新

- 状態: 承認済み（2026-12-25、小川さん）
- 調査日: 2026-12-25。版・監査の件数はこの日の値

## 決定

| 順 | 対象 | 版 | いつまでに | 主な効果 |
|---|---|---|---|---|
| 1 | firebase-tools（apps/web・開発用） | 15.40.0 → 16.0.1 | 承認後すぐ | 開発用の tar 18 件（high 17・medium 1）と uuid 1 件が消える |
| 2 | @google-cloud/secret-manager（apps/rpa-worker） | 5.6.0 → 8.1.1 | 媒体の監視を再開する前 | 動いているコードの uuid 1 件が消える |
| 3 | `prisma`・`@prisma/client`（apps/web。両方そろえる） | 6.19.3 → **7.10.1**（8 にはしない） | 本番で最初の migrate をする前 | 修正が出なくなった 6 系を抜ける |

3 では `overrides` で `effect` を `^3.22.1`、`mysql2` を `^3.25.0` にする。**7.10.1 に上げるだけでは high が残るため**です。prisma 7.10.1 はこの 2 つを `effect` 3.20.0・`mysql2` 3.24.4 にぴったり固定しているので、overrides は上流の固定を差し替えることになります。CLI が動くことは、3 の完了の条件の `migrate deploy` と seed で確かめます。

lockfile の写しで試した結果は次のとおりです（インストール・テストはしていません）。

| 状態（apps/web の `npm audit`） | high | moderate |
|---|---|---|
| 今 | 5 | 14 |
| firebase-tools 16 ＋ Prisma 7.10.1（overrides なし） | 4 | 11 |
| 上に overrides を足す | 0 | 11 |
| 参考: Prisma 8.0.1 だけ（firebase-tools は 15 のまま） | 1（tar） | 14 |

apps/rpa-worker は、secret-manager 8.1.1 で 5 件 → 0 件です。Dependabot アラートは 22 件 → 2 件（minimatch。下の「残るもの」）になる見込みです。

## 状況

- Dependabot はメジャー版を自動の PR にしない設定で、計画して上げる
- `npm audit fix`（メジャー版を上げない修正）で直るものは 0 件
- apps/web・apps/rpa-worker とも、まだ業務では使っていない（PoC の段階）
- [Prisma の公式の方針](https://www.prisma.io/docs/orm/versioning-and-support): 6 系は 2026-11-19 から修正なし。7 系は 2028-06-22 まで不具合と脆弱性を修正。8 系が最新（8.0.1 は 2026-12-22 公開）

## 脆弱性は実際に当たるか

| 対象 | 使われる場所 | 当たるか |
|---|---|---|
| tar（firebase-tools 配下） | 開発用 | 低い。脆弱性は細工した書庫の展開などで起きる。firebase-tools が直接 tar を読み込むのは App Hosting のデプロイ用の 1 ファイルで、している操作は作成（`tar.create`）。E2E のエミュレーターはそこを通らない |
| uuid（rpa-worker） | **本番で動く** | 当たらない。使い方は `v4()` だけで、条件（v3/v5/v6 に buf を渡す）に合わない |
| effect・deepmerge-ts（Prisma CLI 配下） | 開発用（migrate・generate） | 低い。利用者の入力は渡らない |
| mysql2（Prisma 7 の CLI 配下） | 開発用 | 当たらない。使う DB は PostgreSQL（[条件は MySQL の特定の設定](https://github.com/advisories/GHSA-f763-mv98-7rv9)） |
| glob・minimatch など（firebase-admin 配下） | **本番のコードの依存に含まれる** | 呼び出し経路は未確認。firebase-admin は最新で、上流の更新待ち |

緊急のものはありません。上げる主な理由は、修正が出る版に乗ることと、本当に危ないアラートが埋もれないようにすることです。

## 理由（順序と時期）

- **firebase-tools を先に**: 開発用の依存で、high のアラートが一番多く消える。ただし本番のコードの間接依存（google-auth-library など）も、firebase-admin が許す範囲で上がる（PR #107 で受け入れた）
- **secret-manager を次に**: 媒体の監視を業務で使い始める前なら、デプロイで不具合が出ても業務に響かない
- **Prisma は 8 ではなく 7**
  - 8 は[クエリの書き方が全面的に変わる](https://www.prisma.io/docs/orm/coming-from-prisma-orm-7)。このリポジトリではテスト以外の 52 ファイル（クエリ呼び出し約 150 か所）と、Prisma をモックするテスト 29 ファイルが対象
  - 8 は公開から 3 日。7 は 2028-06-22 まで修正が出る
  - 7 なら `schema.prisma`・マイグレーション・クエリをほぼそのまま使える
- **Prisma を本番の前に**: 7 は DB への接続の仕組みが変わる。本番を動かす前なら、利用者への影響なしに直せる

## 破壊的変更と、直す場所

### 1. firebase-tools 16

出典: [v16.0.0](https://github.com/firebase/firebase-tools/releases/tag/v16.0.0)・[v16.0.1](https://github.com/firebase/firebase-tools/releases/tag/v16.0.1)

| 変更 | このリポジトリ |
|---|---|
| **エミュレーターに Java 25 以上が必要** | **要対応**。手元の既定は Java 16（Homebrew に 21 もあるが足りない）。先に 25 を入れる |
| `firebase.json` の古いキー `firebase`・`rules`、`emulators.apphosting.startCommandOverride` の廃止 | 該当なし（`apps/web/firebase.json` を確認） |
| Dart の関数、タスクキューの関数名の検査、`init` の Extensions の廃止 | 該当なし（使っていない） |

直すのは `apps/web/package.json`・`package-lock.json` と、`apps/web/TESTING.md`（Java 25 の要件を足す。Node の要件の記述も直す）。

### 2. secret-manager 6・7・8

出典: [CHANGELOG](https://github.com/googleapis/google-cloud-node/blob/main/packages/google-cloud-secretmanager/CHANGELOG.md)

| 版 | 破壊的変更 | このリポジトリ |
|---|---|---|
| 6 | Node 18 以上 | 影響なし |
| 7 | Node 22 以上 | 影響なし（イメージは 24） |
| 8 | `EnableManagedRotationRequest` の参照先と項目名の変更 | 該当なし（使っていない） |

- `apps/rpa-worker/src/secrets.ts` は書き換え不要の見込み（型チェックで確かめる）
- 直すのは `apps/rpa-worker/package.json`・`package-lock.json`
- `@types/node` は `^20` のまま。型チェックが通らなければ、同じ PR で上げる
- 間接の依存（google-gax 4 → 6 など）の変更点は未確認

### 3. Prisma 7

出典: [7 への移行ガイド](https://www.prisma.io/docs/orm/more/upgrade-guides/upgrading-versions/upgrading-to-prisma-7)

| 変更 | 直す場所（`apps/web/`） |
|---|---|
| DB ごとの driver adapter が必須 | `package.json`（`@prisma/adapter-pg` を追加）、`src/lib/prisma.ts`・`prisma/seed.ts`・`e2e/seed.ts` の `new PrismaClient()` |
| `datasource` の `url` は非推奨。設定ファイルに置く | `prisma/schema.prisma` の `url` を消す（`prisma.config.ts` には設定済み） |
| `.env` を自動で読まない | `prisma.config.ts` は対応済み。`e2e/seed.ts` は `e2e/global-setup.ts` から呼ばれ、接続先が明示されていないので、E2E 用の接続先を渡す。**開発用の DB に書き込まないことを確かめる** |
| `migrate dev` が generate と seed を実行しない | `package.json`（`build` の前と `pretest:e2e` で `prisma generate`）。今は `build` に generate が無い |
| 接続プールの既定が変わる（`pg` は接続の待ち時間の上限なし。6 は 5 秒） | `src/lib/prisma.ts` で上限の時間と接続数を指定する |
| 不正な TLS 証明書を無視しなくなる | 本番の接続で確かめる。検証を無効にする回避はしない |
| ESM（`"type": "module"`）と `target: ES2023` が手順にある | `package.json`・`tsconfig.json`。`"type": "module"` にすると `playwright.config.ts`・`e2e/global-setup.ts` の `__dirname` が動かなくなる。必要かどうかは実装で確かめる |
| Node 20.19 以上・TypeScript 5.4 以上 | 満たしている（22.22.0・5.9.3） |
| `$use`・metrics の廃止 | 該当なし |
| `generator` は `prisma-client` と `output` が前提 | 対応済み |

移行ガイドで確認できず、実装で確かめること。

- `prisma.config.ts` の `engine: "classic"` は削除が必要になる見込み
- 接続先の URL の `?schema=public`、手元の `prisma dev` で付けている `pgbouncer=true` が adapter でどう扱われるか
- 本番の接続文字列の形が adapter で使えるか

### 参考: Prisma 8（今回は上げない）

出典: [移行ガイド](https://www.prisma.io/docs/guides/upgrade-prisma-orm/postgresql)・[7 との違い](https://www.prisma.io/docs/orm/coming-from-prisma-orm-7)

- `PrismaClient` が無くなり、全クエリを書き直す。`generate`・seed コマンドが無くなる
- マイグレーションの仕組みが変わる（`db sign`・`db migrate`）
- 日付だけ・時刻だけの列が `Date` ではなく文字列になる。`increment` の書き方も変わる（`src/app/api/qr/[id]/route.ts`）
- Node 22.18 以上・TypeScript 5.9 以上、`module: nodenext`

## PR の分け方・確かめ方・戻し方

1 PR 1 パッケージで、`CONTRIBUTING.md` の流れ（develop へ squash）に従います。前の PR を入れてから次を始めます（1 と 3 は同じ lockfile を変えるため）。

**始める前に**: 上げる前の状態で lint・単体テスト・E2E・build を実行し、結果を記録します（上げたあとの失敗を見分けるため）。

| PR | 完了の条件 | 戻し方 |
|---|---|---|
| 1 firebase-tools | `npm run lint`・`npm test`・`npm run test:e2e`（認証と書類の保存のテストを含めて全部）・`npm run build` | PR を revert して `npm ci`。Java 25 は残してよい |
| 2 secret-manager | `npm run build`（tsc）・`npm test`・イメージを作って中で `smoke:browser`。テストはシークレットの読み取りを通らないので、デプロイ後に実際の読み取りを 1 回確かめる | 1 つ前のリビジョンへ戻し、PR を revert |
| 3 Prisma 7 | 上の 1 と同じ一式に加えて、空の DB への `prisma migrate deploy` と両方の seed。`?schema`・接続の時間の上限を確認。`security` のレビュー（DB 接続と TLS） | PR を revert して `npm ci` と `prisma generate`。スキーマは変えないので DB の戻しは不要 |

- 2 のデプロイと、媒体にアクセスする確認は、小川さんの承認を得て行う（媒体は読み取りだけ）。監視の再開前とデプロイの後は kanshi に知らせる
- 3 は本番の接続を手元では確かめられない。本番に最初に出すときの確認項目に残す

## Node の版

| パッケージ（上げた後） | engines | 手元 22.22.0 | イメージ 24 |
|---|---|---|---|
| firebase-tools 16.0.1 | `>=22.0.0 \|\| >=24.0.0` | 合う | 対象外 |
| superstatic 12（firebase-tools の依存） | `^22.12.0 \|\| 24 \|\| 26` | 合う | 対象外 |
| secret-manager 8.1.1（google-gax 6） | `>=22` | 合う | 合う |
| Prisma 7.10.1 | `^20.19 \|\| ^22.12 \|\| >=24.0` | 合う | 対象外 |
| 参考: Prisma 8.0.1 | `^22.18.0 \|\| ^24.11.0 \|\| >=26.0.0` | 合う | 対象外 |

Node の版を変える必要はありません。間接の依存すべての engines は未確認なので、`npm ci` の警告を確かめます。

## 代わりの案

| 案 | 利点 | 欠点 | 判断 |
|---|---|---|---|
| Prisma 6 のまま `overrides` だけ（`effect` `^3.22.1`・`deepmerge-ts` `^8.0.2`） | 変更が最小で、戻しやすい。Prisma 配下の high が消える | 6 系は修正が出ない。deepmerge-ts はメジャー版の差し替えになる | 不採用。3 が遅れる場合のつなぎには使える |
| Prisma 8 へ直接上げる | 本番前なので DB の移行は軽い。次の大きな移行が遠くなる | 全クエリとテストの書き直し。公開直後。`increment` など書き方の違いが多い | 今回は不採用 |
| firebase-tools 15 のまま tar を `overrides` で 8 系にする | Java 25 が要らない | 本体が `^7.5.21` を指定しており、動作の保証がない | 不採用。Java 25 を入れられない場合だけ再検討 |
| rpa-worker の uuid だけ `overrides` | secret-manager を上げずに済む | 使っている版の組み合わせが上流の想定から外れる。当たらない脆弱性のためには割に合わない | 不採用 |
| 何もしない | 作業なし | high のアラートが残り、新しい指摘が埋もれる | 不採用 |

## 影響

- 開発環境に Java 25 が必要になる
- Prisma 7 では DB 接続の設定（プール・TLS）をコードで持つ。本番では、接続数 × 同時に動くインスタンス数が DB の上限を超えないように指定する
- データの形・画面・API は変えないので、`docs/data-model.md` の変更と性能の予算の追加はない。Prisma 7 の PR では、接続の時間切れが E2E で出ないことを確かめる
- 費用の増える変更はない（インフラの変更もない）
- `overrides` は、上流が直ったら消す

### 残るもの

- minimatch のアラート 2 件（apps/web）。firebase-tools 16 に上げても、firebase-admin の配下と共有している版が残る
- `npm audit` の moderate 11 件（apps/web）。firebase-tools と firebase-admin の配下

## やらないこと

- Prisma 8 への移行
- 監査の件数を 0 にするための、firebase-admin 配下への `overrides`
- ほかのパッケージのメジャー版の更新、Node の版の変更
- スキーマ・クエリの書き換え（Prisma 7 で必要なものを除く）
- Dependabot の設定の変更

## 見直す条件

| 対象 | 条件 |
|---|---|
| Prisma 8 | 2027-12 に一度見直し、2028-06-22（7 系の修正の終了）より前に移行を終える。必要な機能が 8 にしかない場合も見直す |
| `overrides` | Prisma の更新のたびに、外しても high が出ないか確かめる |
| 残りの moderate | firebase-admin の新しい版が出たとき（週次の Dependabot の PR で確認） |
| 緊急度 | 当たらないとした脆弱性の使い方が変わったとき、critical が出たときは、この順序を待たずに対応する |

## 実施の記録（2026-12-25）

| 順 | PR | 確かめたこと |
|---|---|---|
| 1 | #107 | Java 25 を入れ、lint・単体テスト・build・E2E（全部）が通った。npm audit は high 5 → 4、moderate 14 → 11。本番のコードの間接依存（google-auth-library 11.2.0 → 11.4.1 など）も範囲内で上がるのを受け入れた。apps/web を初めてデプロイするときに、ログインと書類の保存・ダウンロードを確かめる |
| 2 | #108 | rpa-worker の npm audit は 5 → 0。build・テストが通った。Cloud Build でイメージを作り、中で Chromium の起動と、新しいライブラリが Secret Manager に届くことを確かめた（値には触れない）。ほかの本番の依存が使う間接の依存の版は変わらない。実際のシークレットの読み取りは、デプロイ後に媒体の監視を動かすときに確かめる |
| 3 | この PR | 下の「3 の実装で決めたこと」 |

### 3 の実装で決めたこと

- `PrismaClient` の作り方を `src/lib/prisma-client-factory.ts` にまとめ、アプリと 2 つの seed から使う
  - `?schema=` は pg が解釈しないので、adapter の `schema` の指定に移す。`public` 以外のスキーマを指定して、マイグレーションと seed の書き込みがそのスキーマに入ることを確かめた
  - `pgbouncer` は Prisma 6 のエンジン向けの指定なので外す。`connection_limit` は接続数の上限として引き継ぐ（既定は 10）
  - 空きの接続を待つ時間の上限を 5 秒にする（pg の既定は無制限）。接続を 1 本に絞って、2 本目が 5 秒で失敗することを確かめた
  - TLS の検証を緩める指定は足さない
  - 本番で、ソケットでもループバックでもない相手に TCP でつなぐときは、証明書を検証する `sslmode` を必須にする（無い・`disable`・`no-verify` なら止める）。pg は `sslmode` が無いと平文でつなぐため（Prisma 6 の既定は `prefer`）
  - Prisma 6 だけの指定（`connect_timeout`・`pool_timeout`・`socket_timeout`・`statement_cache_size`・`sslaccept`・`sslidentity`）は、黙って効かなくなるので、名前だけを挙げて止める。`sslcert` は意味が変わる（pg ではクライアント証明書。CA は `sslrootcert`）
  - 接続先の URL が読めないときは、入力（パスワード）を含まないエラーにする
- アプリの `prisma` は、最初に使うときにクライアントを作る。読み込んだだけでは `DATABASE_URL` を要求しない（Prisma 6 と同じ振る舞い。DB に触れない単体テストやビルドを止めない）
- E2E の DB の接続先を `e2e/database-url.ts` に固定し、seed・アプリの両方に渡す。シェルや `.env` の `DATABASE_URL` は使わない（開発用・本番の DB に書き込まないため）。別の DB で動かすときは `E2E_DATABASE_URL` で差し替える。E2E の seed は、接続先がローカル（localhost）でなければ止まる
- `pretest:e2e` に `prisma generate` を足す。`build` には足さない（`prisma generate` は `DATABASE_URL` を要求するため。今はデプロイの仕組みがないので、作るときに決める）

## 確かめていないこと

- 本番の接続文字列の形（Cloud SQL への接続のしかた・TLS）が adapter で使えるか。apps/web を本番に初めて出すときに確かめる。そのとき次も決める
  - 接続数の上限（`connection_limit` × インスタンス数の上限が、rpa-worker と合わせて DB の上限を超えないこと）
  - DB 側で暗号化を必須にするか（kanshi に依頼）
  - デプロイでは `npm ci` で lockfile どおりに入れる（overrides の版を固定するため）
  - 本番イメージに Prisma の CLI 一式が入る（`@prisma/client` が `prisma` を peer 依存にしているため）。Next.js の standalone 出力などで、実行に要らないものを含めない構成にするか
- `prisma migrate deploy` は Prisma の別のエンジンで接続するので、TLS の扱いがアプリと違う。migrate が通っても、アプリが安全につながる確認にはならない
- 間接の依存すべての engines
