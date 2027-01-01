# ats-wireframe プロジェクトルール

全社ルールは `.claude/rules/obt-company.md`、性能の決まりは `.claude/rules/obt-performance.md`（どちらも kanshi が配布。ここでは直さない）。このファイルには、このプロジェクトだけの約束を書く。

ATS（採用管理システム）の設計ドキュメント（HTML、GitHub Pages で公開）と PoC（`apps/web`: Next.js + Prisma、`apps/rpa-worker`: 媒体 RPA ワーカー）。GCP プロジェクトは `fujiarte-ats`。

## 言語ルール
- ユーザーとのコミュニケーション、コミットメッセージ、コード内コメントは日本語

## 設計ドキュメントの運用
- 設計ドキュメントは全て HTML。変更後は GitHub Pages に反映する（このリポジトリは **Public**。秘密・内部の機微情報を載せない）

## 全社インフラチーム（kanshi）との連携

全社のインフラチームは `/Users/ogawatakuya/projects/kanshi`（kanshi）。`obt-kanshi` プロジェクトで全プロジェクトの設定・コスト・公開面・権限を**読み取り専用**で日次点検し、Slack に通知している。

- **新規の GCP / Firebase プロジェクト、GitHub リポジトリ、Cloudflare 等の作成は、kanshi に依頼する**（標準構成: `kanshi/infra-team-charter.md` §4.2）。自分で作らない
- 共通の監視ルール: `kanshi/monitoring-rules.md`（このリポジトリには複製しない）
- **監視の台帳の本体は kanshi の非公開リポジトリ（`ledgers/ats-wireframe.md`）にある**（2026-12-25 から。このリポジトリは Public のため）。`docs/monitoring.md` は、従っているルール・実装済みの項目名・台帳の置き場所だけを書く短い説明で、しきい値・検知の穴・インスタンス名・シークレット名とその状態・認証のない入口・本番の状態・障害記録の詳細は書かない
- 公開エンドポイント・Rules・サービスアカウント・シークレット・スケジュール関数・アラート・バックアップを増減／変更したら、**同じ変更の中で、台帳に書く内容をまとめて kanshi に渡す**（反映は kanshi が行う）。実装済みの項目が増減したときだけ `docs/monitoring.md` の項目名も直す
- 媒体 RPA の Cloud Scheduler を再開する前に kanshi に知らせる（再開に合わせて、kanshi が媒体の監視の失敗のアラートを足すため）
- 本番の IAM・公開設定・Rules・課金設定の変更は、事前に「何を・なぜ・戻し方」を提示して小川さんの承認を得る。権限付与や組織ポリシーの変更は、小川さんが実行する
- kanshi の日次点検（Slack の `[設定点検]`）で指摘を受けた項目は、対応状況を kanshi に渡す（台帳への反映は kanshi が行う）
- セッションを始めたら、open なラベル `kanshi` の Issue を確認する（このリポジトリの Issue と、togawa-design/kanshi の Issue のうち ats 宛てのもの）
- 秘密情報（トークン・鍵・Webhook URL・パスワード）は、CLAUDE.md・md・チャット・コミットに平文で書かない。保管は Secret Manager 等
- バックアップ整備の依頼: `kanshi/handoffs/backup-request.md` §4（Cloud SQL の自動バックアップ・PITR・削除保護）

## 技術構成
| 項目 | 内容 |
|---|---|
| 設計ドキュメント | ルートの HTML（GitHub Pages で公開） |
| 画面・API（PoC） | `apps/web`: Next.js + Prisma（PostgreSQL）。認証・ファイルは Firebase（Auth・Storage） |
| 媒体 RPA | `apps/rpa-worker`: TypeScript のワーカー |
| GCP | `fujiarte-ats`（Cloud SQL・Cloud Run・Cloud Scheduler・Secret Manager など） |

## コマンド（`apps/web` で実行）
| 目的 | コマンド |
|---|---|
| 開発サーバー | `npm run dev` |
| lint | `npm run lint` |
| テスト | `npm test`（Vitest） |
| E2E | `npm run test:e2e`（Docker の PostgreSQL と Firebase エミュレーター） |

- 終わる前の自動チェック（Stop フック）はリポジトリ直下の package.json を見る。直下には `typecheck` / `lint` / `test` がないため、今は動かない。`apps/web` を変えたら、上の lint とテストを自分で実行する

## 参照マップ（reviewer が仕様を確かめるときに読む）
| 何 | どこ |
|---|---|
| 要件 | `requirements.html` |
| 全体の構成 | `architecture.html`・`dataflow.html` |
| 画面の仕様 | `screen-spec.html`・`agency-wireframe.html`・`liff-wireframe.html` |
| データの形 | `table-spec.html`・`apps/web/prisma/` |
| 連携の仕様 | `integration-spec.html`・`media-rpa-poc.html` |
| セキュリティ | `security.html` |
| テストと完了の定義 | `apps/web/TESTING.md` |
| Git の運用 | `CONTRIBUTING.md` |
| 監視 | `docs/monitoring.md`（短い説明。台帳の本体は kanshi の非公開リポジトリ） |
| 運用の手順書 | `docs/runbooks/`（メンテナンスモードなど） |

## ブランチ
- `CONTRIBUTING.md` の流れ（作業ブランチ → develop は squash、develop → main は merge commit）に従う。全社の標準（main 1 本）の例外（2026-12-25、小川さんの決定）

## エージェント
- 共通 9 人（`.claude/agents/`。kanshi が配布）: `pm-requirements` / `ux-designer` / `system-architect` / `tester` / `reviewer` / `security` / `ui-check` / `infra-check` / `docs`
- 進め方は全社ルールの「進め方」。取りまとめはメインの Claude
- push・PR の前に `reviewer` のレビュー済みの印が要る（フックで止まる）

