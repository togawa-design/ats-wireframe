# 監視台帳 (ats-wireframe)

最終更新: 2026-12-25
対象: フジアルテATS本体(`apps/web`) + 媒体RPAワーカー(`apps/rpa-worker`)
参照ルール: kanshi 監視共通ルール v0.1 草案(`monitoring-rules.md` §6.1/§8)

このファイルは「何を使っているか／使っていないか」を判定できる状態にすることが目的。
`要確認` はコード/リポジトリからは判断できず、インフラ側(GCPコンソール等)での確認が必要な項目。

---

## 1. プロジェクト一覧

| 項目 | 内容 |
|---|---|
| GCPプロジェクトID | `fujiarte-ats`(`.env.example`に明記。本番/開発の環境分離は**未確認**) |
| E2E専用Firebaseプロジェクト | `fujiarte-ats-e2e`(ローカル/E2E専用、Auth・Storageエミュレータのみ) |
| 請求アカウント | 要確認(kanshi側 `01AAA0-78083D-2FB705` への統合対象か未確認) |
| ラベル(product/env/owner) | 未確認・未設定と思われる |
| リージョン | `asia-northeast1`(Cloud SQLインスタンス名 `fujiarte-ats:asia-northeast1:fujiarte-ats-db` より) |

**差分(ルール2.1との不一致)**: dev/prod環境分離の有無が設定ファイルから読み取れない。単一プロジェクト`fujiarte-ats`のみ使っている場合はルール2.1 MUSTに抵触するため要確認。

## 2. 公開エンドポイント台帳(§2.3)

`apps/web`に認証ミドルウェア(`middleware.ts`)は無く、各ルートが個別に認証チェックを行っている。

| エンドポイント | 公開範囲 | 認証/認可 | 用途 |
|---|---|---|---|
| `/api/webhooks/line` | 公開(必須) | LINE署名検証(`verifyLineSignature`) | LINE Messaging Webhook受信 |
| `/api/line/register` | 公開(必須・LIFF経由) | LIFF IDトークン検証 | 友だち登録とapplicantの紐付け |
| `/api/mypage/me`, `/api/mypage/profile`, `/api/mypage/documents` | 公開(必須・LIFF経由) | `getApplicantFromRequest`(LIFF IDトークン検証、`src/lib/mypage-auth.ts`) | 応募者本人向けマイページAPI |
| `/api/qr/[id]/image` | 公開(認証なし) | なし | QRコード画像配信。IDが推測困難なUUID前提の設計 |
| `/api/qr/[id]` | 公開(認証なし、未調査) | なし想定 | QRスキャン計測用リダイレクト |
| `/api/auth/session` | 準公開 | Firebase IDトークン検証 | 管理画面ログインのセッションCookie発行 |
| `/api/export/applicants`, `/api/export/offers` | 非公開 | `getCurrentStaff`(社内Staffセッション必須) | CSVエクスポート |
| 管理画面全般(`(app)/*`) | 非公開 | 各Server Component/Actionで`getCurrentStaff`/`assertCanManage` | 社内担当者向け |

**Cloud Run `allUsers`公開の有無**: apps/webがCloud RunとFirebase App Hostingのどちらで動くか未確定(`.env.example`に両論併記)。デプロイ方式が確定した時点で台帳化が必要。

## 3. Rules公開範囲台帳(§2.3/§2.4)

- **Firestore**: 未使用。本アプリのデータストアはCloud SQL(PostgreSQL) + Prismaであり、Firestoreは使っていない。
- **Storage Rules**(`apps/web/storage.rules`): クライアントからの読み書きを全面禁止(`allow read, write: if false`)。アップロード/ダウンロードは常にFirebase Admin SDK経由のサーバーサイド処理(`src/lib/firebase/storage.ts`)。`allow read: if true`は存在しない。

## 4. サービスアカウント一覧

要確認(GCPコンソール側)。コードから読み取れる利用箇所:
- `apps/rpa-worker`: Secret Manager(`@google-cloud/secret-manager`)、Cloud SQL Connector(`@google-cloud/cloud-sql-connector`)にアクセスするSAが必要
- `apps/web`: Firebase Admin SDK(本番ではApplication Default Credentials想定、`.env.example`に明記)

サービスアカウントキー(JSON)の発行有無・棚卸しは未実施。

## 5. シークレット一覧(名前・保管先・用途。値は記載しない)

| 名前 | 保管先(本番) | 用途 |
|---|---|---|
| `DATABASE_URL` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | Secret Manager想定(`.env.example`) | Cloud SQL接続 |
| `LINE_CHANNEL_SECRET` / `LINE_CHANNEL_ACCESS_TOKEN` | Secret Manager(`apps/rpa-worker/src/secrets.ts`で読み書き実装あり) | LINE Messaging API |
| `LINE_LOGIN_CHANNEL_ID` | 未確認 | マイページLIFF IDトークン検証 |
| `GOOGLE_APPLICATION_CREDENTIALS` | ローカル開発専用。本番はADCのため未使用 | Firebase Admin SDK |
| 媒体RPA用ログイン情報・storageState | Secret Manager(`apps/rpa-worker/src/secrets.ts`で`getSecret`/`setSecret`実装あり) | RPA自動ログインのセッション再利用 |
| Firebase Web設定(`NEXT_PUBLIC_FIREBASE_*`) | 公開値(秘密情報ではない) | クライアント側Firebase初期化 |

### 5.1 Secret Manager(`fujiarte-ats`)の実在シークレット(2026-12-24時点)

| シークレット | 版 | 参照元 | 状態 |
|---|---|---|---|
| `db-postgres-password` | 1(10/09、無効化はしていない), **2(12/24、使用中)** | Cloud Run `rpa-worker` の環境変数 `DB_PASSWORD`(**版2に固定**) | 使用中。Cloud SQL `postgres` ユーザーのパスワード。版1はCloud SQL側と一致していなかった(§11) |
| `mynavi-storage-state` | なし(空) | `rpa-worker`(`watcher-core.ts` が `${slug}-storage-state` を参照) | **使用中だが空**。Scheduler `rpa-watch-mynavi` が参照 |
| `kimisuka-storage-state` | なし(空) | 同上 | **使用中だが空**。Scheduler `rpa-watch-kimisuka` が参照 |
| `doda-storage-state` | なし(空) | 同上 | **使用中だが空**。Scheduler `rpa-watch-doda` が参照 |
| `mynavi-tenshoku-storage-state` | なし(空) | なし(アダプタがTS未移植) | **未使用**。移植時に使う予定の入れ物 |
| `offerbox-storage-state` | なし(空) | なし(アダプタがTS未移植) | **未使用**。同上 |
| `rekatsu-storage-state` | なし(空) | なし(アダプタがTS未移植) | **未使用**。同上 |
| `baitai-credentials` | なし(空) | なし(コードからの参照なし) | **未使用**。媒体ログイン情報の保管先として作成したが未投入 |

ローテーション手順(`db-postgres-password`): ①新しい値を手元のファイル(権限600)に生成 ②Cloud SQL Admin API の `users.update` にファイルからJSONで渡して設定(`gcloud sql users set-password --password=…` は引数がgcloudのログに残るため使わない) ③`gcloud secrets versions add db-postgres-password --data-file=…` ④`gcloud run services update rpa-worker --update-secrets=DB_PASSWORD=db-postgres-password:<新しい版>` で新リビジョンを出す ⑤ファイルを削除。値はチャット・md・コミット・ログに出さない。

## 6. ログ設計

| 項目 | 現状 |
|---|---|
| 監査ログ(アプリ内蔵) | `AuditLog`テーブルに実装済み(`src/lib/audit-log.ts`、INSERT ONLY)。記録イベント: `login`, `logout`, `export`, `status_change`, `offer`, `acceptance`, `line_send`, `edit_applicant`, `document_export`(`staff_id`, `target_type/id`, `before/after_value`, `ip_address`を記録)。管理画面に一覧表示あり(`/masters/audit-logs`) |
| 構造化ログ(ルール§3.2) | 2026-12-24実装(`apps/web/src/lib/security-log.ts`)。標準出力にJSON 1行(`severity`, `message`, `event`, `result`, `uid`(Staff IDのSHA-256先頭16桁), `reason`, `permission`, `targetType/Id`, `requestId`(Cloud Runのトレース), `ip`)。氏名・メール・トークンは出さない。記録するevent: `auth.failed`(理由: `invalid_token`/`email_missing`/`not_registered`/`inactive`/`session_invalid`/LIFFの`missing_token`・`invalid_liff_token`・`applicant_not_found`/LINE Webhookの`invalid_signature`)、`permission.denied`(`assert*`の拒否と、管理画面・分析・エクスポートAPIの権限チェック)、管理者操作の`staff.invited`/`staff.role_changed`/`staff.position_access_changed`/`staff.activated`/`staff.deactivated`、監査ログと同じ事象の`auth.login`/`auth.logout`/`data.exported`/`selection.*`/`line.sent`/`applicant.edited`。ログイン失敗は担当者が特定できないため`AuditLog`テーブルには入れず、構造化ログにだけ出す |
| 構造化ログ(`apps/rpa-worker`) | 2026-12-25実装、同日本番にデプロイ(`apps/rpa-worker/src/run-outcome.ts`)。`POST /run/:media` の1回ごとに標準出力へJSON 1行。成功は`severity: INFO`・`event: rpa.watch.succeeded`(`media`, `newCount`, `totalCount`, `requestId`)。失敗は`severity: ERROR`・`event: rpa.watch.failed`(`reason`: `session_expired`/`error`/`exception`、`detail`はエラーメッセージを300文字までに切ったもの)。応募者の一覧(氏名などのラベル)はログに出さない。HTTPの応答の本文からも外した(コードは2026-12-25。本番は次のデプロイから。今の本番は媒体の監視が動いておらず、一覧は常に空)。新着はDBの`applicant_watch_new_log`に残る |
| Cloud Audit Logs(データアクセス) | 要確認(有効化状況不明) |
| アクセスログ(4xx/5xx集計) | 未確認・未整備と思われる |
| CI/CDログ | GitHub Actions未導入(`.github/workflows`が存在しない)。デプロイ実施記録なし |

**差分**: 認証失敗・権限拒否・管理者操作・エクスポートの記録はルール3.2を満たした(2026-12-24)。残り: マスター(媒体・タグ・選考フロー・学校・リッチメニュー・アンケート)の設定変更は`event`付きで記録していない。ATS本体は本番未稼働のため、Cloud Loggingでの確認は本番投入後。

## 7. アラート一覧(§4.2 A1〜A10 実装状況)

| # | 内容 | 状況 |
|---|---|---|
| A1 | 5xx率急増 | **実装済み(kanshi)**。アラートポリシー「[kanshi] Cloud Run のエラー(5xx)急増」(Cloud Runの`request_count`のうち5xx、5分間の合計が2を超えたら通知。プロジェクト内の全Cloud Runが対象)。2026-12-25に有効・通知先1件を確認 |
| A2 | 認証失敗急増 | 未実装(失敗ログは2026-12-24から`event=auth.failed`で出る。ログベースのメトリクスで集計可能) |
| A3 | リクエスト急増 | **実装済み(kanshi)**。アラートポリシー「[kanshi] Cloud Run の呼び出し急増」(Cloud Runの`request_count`、5分間の合計が100を超えたら通知)。2026-12-25に有効・通知先1件を確認 |
| A4 | Uptime | 未実装 |
| A5 | IAM変更検知 | 未実装 |
| A6 | Rulesデプロイ検知 | 未実装 |
| A7 | Secret Manager異常アクセス | 未実装 |
| A8 | Scheduler失敗検知 | 専用のアラートは無い。ジョブは`rpa-watch-mynavi`/`-kimisuka`/`-doda`の3つ(15分ごと、`attemptDeadline` 180秒、**再試行0回**(`retryConfig.retryCount`未設定で既定の0回)、2026-12-24から一時停止中)。`rpa-worker`は媒体側の失敗を5xxで返すので(2026-12-25〜)、A1の5xxのアラートで拾えるのは**3媒体とも同時に失敗したときだけ**。3ジョブは同じ時刻に動くため、全部が失敗すると5分間に3件となり通知されるが、1媒体だけの失敗(例: 1媒体のセッション切れ)は5分間に1件で、しきい値(2を超える)に届かず**通知されない** |
| A9 | コスト異常 | 未実装 |
| A10 | `allUsers`新規公開検知 | 未実装 |

A1・A3はkanshiが入れたアラートポリシーで実装済み(2026-12-25確認)。残りは中央(kanshi)側の仕組みが整い次第、本プロジェクトを対象に組み込む。

## 8. 使用技術の台帳(§6.1) — 脆弱性発生時に「影響の有無」を即答するための一覧

### 8.1 apps/web(フジアルテATS本体)

| 項目 | 内容 | EOL |
|---|---|---|
| 言語/ランタイム | Node.js(ローカル確認: v22.22.0。本番の固定バージョンは未確認、`package.json`に`engines`指定なし) | Node 22 LTS: 2027-04予定(要最新確認) |
| フレームワーク | Next.js 16.5.3(App Router) | - |
| UI | React 19.3.1 / React DOM 19.3.1 | - |
| 言語処理系 | TypeScript 5.9.3 | - |
| DBアクセス | Prisma 6.19.3 / @prisma/client 6.19.3 | - |
| DB | PostgreSQL(Cloud SQL、バージョン要確認。E2EローカルDockerは`postgres:16-alpine`) | PostgreSQL 16: 2028-11予定 |
| 認証 | Firebase Auth(`firebase` 13.5.1 / `firebase-admin` 14.7.0) | - |
| ストレージ | Firebase Storage | - |
| LINE連携 | `@line/bot-sdk` 11.5.0、`@line/liff` 2.32.1 | - |
| 実行基盤 | Cloud Run または Firebase App Hosting(**未確定**、`.env.example`に両論併記。要確認) | - |
| PHP | **不使用**(リポジトリ全体に`.php`・`composer.json`なし) | - |

### 8.2 apps/rpa-worker(媒体RPAワーカー)

| 項目 | 内容 |
|---|---|
| 言語/ランタイム | Node.js(ベースイメージ由来、固定バージョン要確認) |
| コンテナベースイメージ | `mcr.microsoft.com/playwright:v1.48.0-jammy`(Ubuntu Jammy。Playwright公式イメージにタグ固定済み) |
| フレームワーク | Express 4.22.3 |
| ブラウザ自動化 | Playwright 1.64.0(npm)。**ベースイメージ(1.48.0)と版がずれている**ため、ブラウザを起動する処理は本番で失敗するおそれがある。媒体の監視を再開する前にそろえる |
| DB接続 | `pg` 8.23.1 / `@google-cloud/cloud-sql-connector` 1.13.2 |
| シークレット | `@google-cloud/secret-manager` 5.6.0 |
| 開発用 | TypeScript 5.9.3 / ts-node 10.9.2(テストは`node --test`) |
| 実行基盤 | Cloud Run(`.env.example`に明記) |
| PHP | **不使用** |

版は`apps/rpa-worker/package-lock.json`の値(2026-12-25確認)。本番のイメージは`rpa-worker:fe69013`(2026-12-25デプロイ、リビジョン`rpa-worker-00003-q7x`)。

### 8.3 差分・要対応

- `apps/web`・`apps/rpa-worker`とも本番の正確なNode.jsバージョン固定(Dockerfile/Cloud Run設定での明示)が未確認。EOL判定を速くするため、両方とも`engines.node`の明記とCloud Run側のランタイム設定確認を推奨
- Dependabot: 2026-12-24に`.github/dependabot.yml`を追加し、`main`に取り込んで有効化(`apps/web`・`apps/rpa-worker`のnpmと、`apps/rpa-worker`のDockerイメージ。週次・月曜09:00 JST、PRの宛先は`develop`)。npmのメジャー版は自動PRにしない(書き換えが要ることがあるため計画して上げる)。`playwright`(npm)とPlaywrightのDockerイメージは版をそろえる必要があるので対象外にし、手動で同時に上げる。GitHub Actionsはワークフローが無いため対象外(追加時に足す)。secret scanning・push protectionは有効(2026-12-24確認)。Dependabotアラートとセキュリティアップデートは2026-12-24に有効化。**セキュリティアップデートのPRは既定ブランチ(`main`)宛てに来る**ため、閉じて同じ修正を`develop`で入れる運用にする
- 脆弱性の対応(2026-12-25時点): 有効化した時点のアラートは97件(critical 6・high 45・medium 40・low 6)。Next.jsを16.4.6へ(#79)、マイナー・パッチの更新(#93・#59)、`npm audit fix`(lockfileのみ)で、`npm audit`の残りは`apps/web`が19件(high 5・moderate 14)、`apps/rpa-worker`が5件(moderate)。`apps/web`の残りは、ほぼ`prisma`(8へのメジャー版の更新が要る)と`firebase-tools`(16へのメジャー版の更新が要る。E2Eのエミュレーター用の開発ツール)の配下。ただし moderate の一部(`glob`・`rimraf`・`minimatch`・`gaxios`・`google-gax`系)は、本番で使う`firebase-admin`の配下(`@google-cloud/firestore`経由)にもある。rpa-workerの残りは`google-gax`系(`@google-cloud/secret-manager`のメジャー版の更新が要る)。本番で動いているrpa-workerには、2026-12-25のデプロイ(イメージ`rpa-worker:fe69013`)で反映した
- GitHub Actions自体が未導入のため、CI/CDログという概念がまだ存在しない

## 9. バックアップ/復旧手順(RPO/RTO)

2026-10-27、kanshiからの依頼(`handoffs/backup-request.md` §4)に基づき、`fujiarte-ats-db`(Cloud SQL, `db-f1-micro`, PostgreSQL 16, asia-northeast1)に以下を適用済み:

- 自動バックアップ: 有効(毎日18:00 UTC = JST 03:00開始、7世代保持)
- PITR: 有効(`pointInTimeRecoveryEnabled: true`、トランザクションログ7日保持 → **RPO ≒ 直近7日以内の任意時点**)
- 削除保護: 有効(`deletionProtectionEnabled: true`)

復元テスト: 同日、`fujiarte-ats-db-pitr-test`への point-in-time clone を実施し、接続・テーブル参照が正常に行えることを確認(検証後は削除済み)。ただし本番に実データが無い状態での検証のため、件数一致の確認は`applicant_watch_*`系3テーブルがいずれも0件同士の一致にとどまる。実データ投入後に改めて復元テストを行うことを推奨(RTO未計測)。

パブリックIP(`ipv4Enabled: true`、許可ネットワーク未登録)の扱い: 2026-12-24確認。**現構成ではパブリックIPを外せない**。Cloud Run `rpa-worker` はCloud Runの組み込みCloud SQL接続(`run.googleapis.com/cloudsql-instances`、`/cloudsql/…` のUnixソケット)を使っており、インスタンスにプライベートIPが無いため、この接続はパブリックIP経由で行われる。外すには先に「プライベートIPの付与(VPC+Private Service Access)+Cloud RunのDirect VPC egress」が必要。なお許可ネットワークは未登録のため、パブリックIPへ直接つなげるのはAuth Proxy/Connector(IAM認証あり)経由のみ。

**この対応範囲の限界**: 上記のPITR/バックアップで戻せるのは**Cloud SQL(`fujiarte-ats-db`)のデータのみ**。以下は対象外であり、別途対策が必要:
- Firebase Authのユーザー情報(本システムはStaffのログインにFirebase Authを使用)
- Firebase Storage上のファイル(応募書類等)。バケット`fujiarte-ats.firebasestorage.app`のオブジェクトバージョニングは**無効**(2026-10-27確認、`gcloud storage buckets list`の`versioning.enabled`が空)。誤削除・上書きからの復旧手段が現状無い

**削除保護の副作用に関する注意**: 今後、Cloud SQLインスタンスの作り直し・移行・リージョン変更を行う際は、**先に`--no-deletion-protection`で削除保護を外す手順が必要**になる。該当する計画を立てる際はこの一言を計画書に含めること。

### 重要な発見: 本番DBにATS本体のスキーマが存在しない

`fujiarte-ats-db`に接続して確認したところ、存在するテーブルは`applicant_watch_snapshot` / `applicant_watch_new_log` / `applicant_watch_run_log`(`apps/rpa-worker`の応募者ウォッチ機能用)の3つのみで、`apps/web`のPrismaスキーマが定義する`Staff` / `Applicant` / `AuditLog`等のテーブルは**一つも存在しない**。つまり、ATS本体(apps/web)はこの本番Cloud SQLインスタンスに対してまだマイグレーションが実行されておらず、本番稼働しているのはRPAワーカー側の機能のみと考えられる。ATS本体の本番投入タイミングで、改めてこの監視台帳・バックアップ設定の対象に加える必要がある。

## 10. 本ルールとの差分まとめ(未達項目)

| 項目 | 状態 | 優先度の目安 |
|---|---|---|
| dev/prod環境分離 | 未確認(単一プロジェクトの疑い) | 高 |
| サービスアカウント・請求ラベルの棚卸し | 未実施 | 中 |
| Dependabot導入 | 導入済み(2026-12-24)。アラート・セキュリティアップデートも有効。残りの脆弱性はメジャー版の更新(Prisma 8・firebase-tools 16・secret-manager)待ち(§8.3) | 中(残りのみ) |
| 認証失敗/permission-deniedのログ記録 | 実装済み(2026-12-24、§6)。マスターの設定変更のevent記録は未対応 | 中(残りのみ) |
| A1〜A10アラート | A1(5xx)・A3(呼び出し急増)はkanshiのアラートで実装済み(§7)。残りは未実装 | kanshi側の基盤整備待ち |
| Cloud SQL PITR/バックアップ | **対応済み(2026-10-27)** | - |
| Firebase Storageのオブジェクトバージョニング | 無効(2026-10-27確認)。応募書類の誤削除・上書きからの復旧手段なし | 高 |
| パブリックIPの扱い(許可ネットワーク/Connector方式) | 確認済み(2026-12-24)。現構成では外せない(§9)。プライベートIP化は別途検討 | 中 |
| `rpa-worker` の媒体storageState投入 | 未投入。DB障害(§11)は解消したが、媒体の監視は動いていない。Scheduler 3ジョブは投入まで一時停止中(2026-12-24〜) | 高(監視を動かすなら) |
| `rpa-worker` が媒体側の失敗でも HTTP 200 を返す | 対応済み(2026-12-25、`apps/rpa-worker/src/run-outcome.ts`)。同日本番にデプロイ(リビジョン`rpa-worker-00003-q7x`、戻し先は`rpa-worker-00002-bwv`)。セッション切れを503、取得エラー(storageState無しを含む)・例外を500で返し、Cloud Runの5xxの監視とSchedulerの実行結果で気づける。あわせて構造化ログ(`event`: `rpa.watch.succeeded`/`rpa.watch.failed`、`reason`: `session_expired`/`error`/`exception`、`media`、件数。応募者の一覧は出さない)を出す。HTTPの応答の本文からも応募者の一覧を外した(状態と件数だけ返す。本番は次のデプロイから)。Schedulerの再試行は0回なので、5xxにしても同じ処理が繰り返されることはない。ただしA1の5xxのアラートでは1媒体だけの失敗は通知されない(§7 A8)。Scheduler 3ジョブの再開時に、5xxの監視のままにするか、`event=rpa.watch.failed`のログベースのアラートに切り替えるか(kanshiへの依頼)を決める | 済(残りは再開時の判断) |
| 本番実行基盤の確定(Cloud Run vs App Hosting) | 未確定 | 中 |
| ATS本体(apps/web)の本番マイグレーション未実施 | 未着手(§9参照) | 本番投入前に要対応 |
| `docs/security/advisories.md`(脆弱性判定ログ) | 未作成 | 本件(PHP脆弱性)を機に次に作成予定 |

## 11. 障害記録

### 2026-12-24: `rpa-worker` が DB のパスワード認証エラーで全件失敗(kanshi 依頼 `handoffs/ats-rpa-worker.md`)

- **症状**: Cloud Run `rpa-worker` へのScheduler 3ジョブ(`rpa-watch-mynavi`/`-kimisuka`/`-doda`、15分ごと)のリクエストがすべてHTTP 500。ログが残る11/24以降に成功なし。10/09のデプロイ以降、一度も成功していなかった可能性が高い。
- **原因**: Secret Manager `db-postgres-password`(版1)の値と、Cloud SQL `fujiarte-ats-db` の `postgres` ユーザーのパスワードが食い違っていた(`password authentication failed for user "postgres"`)。worker は媒体のstorageStateが空でも実行結果を `applicant_watch_run_log` に書こうとするため、DB接続の失敗で500になっていた。
- **直したこと**(案A):
  1. `postgres` のパスワードを新しく生成してCloud SQLに設定(値は画面・ログに出さず、ファイル経由でAPIに渡し、作業後に削除)
  2. 同じ値を `db-postgres-password` の版2として追加
  3. `rpa-worker` の `DB_PASSWORD` を版2に固定して新リビジョン `rpa-worker-00002-bwv` をデプロイ
  - 影響確認: `postgres` のパスワードを使っているのは `rpa-worker` のみ(`apps/web` は本番DB未使用、ローカル/E2EはローカルPostgres)
- **確認した結果**: 12/24 17:31 JST、3ジョブを手動実行し、3媒体ともHTTP 200。
- **残っていること**: 200になったのはDB接続が直ったためで、**媒体の監視はまだ動いていない**。storageStateのシークレットが空のため、レスポンスは `{"status":"error","detail":"storageState取得失敗: … has no versions."}`(§5.1)。媒体ごとのRPA専用アカウントを用意し、storageStateを投入するまでこの状態が続く。これを受けて、**Scheduler 3ジョブ(`rpa-watch-mynavi`/`-kimisuka`/`-doda`)を2026-12-24に一時停止した**(PAUSED)。storageStateを投入したら `gcloud scheduler jobs resume <ジョブ名> --project fujiarte-ats --location asia-northeast1` で再開する。
- アプリ専用のDBユーザー(`postgres` 以外)への切り替えは未対応(任意の推奨事項)。

