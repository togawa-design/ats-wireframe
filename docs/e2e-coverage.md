# E2E で押さえている業務の流れ

最終更新: 2026-12-30

全社のテストの決まり（T1 は主要な業務の流れをリリースの前に自動で流す）に合わせた一覧。E2E は `apps/web/e2e/` にあり、GitHub Actions の `E2E`（`.github/workflows/e2e.yml`）が develop・main 宛ての PR で流す。手元では `apps/web` で `npm run test:e2e`。

前提:

- DB は Docker の PostgreSQL（pg_bigm 入り）、認証とファイルは Firebase のエミュレーター。本番にはつながない
- LINE は本物に送らない。トークンを空にして「LINE の設定がない」ときの動きを見るか、127.0.0.1 の偽の LINE の API で確かめる
- データはすべて架空のもの
- ログインは、`e2e/global-setup.ts` がエミュレーターでスタッフとしてサインインした状態を作る（Google のログイン画面そのものは通さない）

## 主要な業務の流れ

| 業務の流れ | 押さえていること | テスト |
|---|---|---|
| 採用の一連の流れ（通し） | エントリーの受付から LINE 連携・選考の進行・内定の通知・結果の確定まで | `scenarios/mvp-hiring-flow.spec.ts` |
| ログインとセッション | 無効なセッションではスタッフのページに応募者の情報が出ない。ログインが監査ログに残る | `invalid-session.spec.ts`・`audit-logs.spec.ts` |
| 応募者の登録・一覧・詳細 | 登録・一覧・削除、絞り込み、キーワード検索、ページ送り、表示列、タグ、架電の記録、書類のアップロード、媒体の CSV の一括登録 | `applicants.spec.ts`・`applicants-filter.spec.ts`・`applicant-search.spec.ts`・`list-pagination.spec.ts`・`applicant-column-preferences.spec.ts`・`applicant-tags.spec.ts`・`applicant-call-log.spec.ts`・`applicant-documents.spec.ts`・`media-csv-import.spec.ts` |
| 応募者の削除 | 登録リンクを発行した応募者も消せる。その人のファイルと書き出しのファイルだけが消える | `applicant-delete.spec.ts`・`export-jobs.spec.ts` |
| 選考の更新 | 応募で選考ができる、ステージの進行と結果の変更、カンバンのドラッグ、結果の一括登録、ステージのスキップの理由、選考フローの編集 | `selections.spec.ts`・`selections-kanban.spec.ts`・`selections-bulk-result.spec.ts`・`selections-stage-skip.spec.ts`・`selection-flows.spec.ts` |
| 面接 | 面接記録の登録・一覧・削除、面接官は担当の応募者と自分の面接だけ | `interviews.spec.ts`・`update-access.spec.ts` |
| 権限 | 職種区分・閲覧のみ・面接官の制限（選考・一括登録・カンバン・CSV・アンケート・架電・登録リンク）、他人の書き出しは開けない、書類を開くと監査ログに残る | `update-access.spec.ts`・`file-access.spec.ts`・`export-jobs.spec.ts`・`business-hours.spec.ts` |
| LINE の連携と送信 | 登録リンクと紐付け、詳細画面のチャット、一斉送信の受付と進み具合・取り消し、送信の回数の制限、二重に送らないこと | `line-register.spec.ts`・`applicant-line-chat.spec.ts`・`line-send.spec.ts`・`broadcast-job.spec.ts`・`send-safety.spec.ts` |
| LINE のリッチメニュー・QR | リッチメニューの作成とタグのルール、QR の発行と読み取りの数 | `rich-menus.spec.ts`・`qrcodes.spec.ts` |
| アンケート | 作成・公開・送信、LIFF からの回答の記録、集計、二重に送らないこと | `survey.spec.ts`・`unbounded-reads.spec.ts`・`followups.spec.ts`・`send-safety.spec.ts` |
| 応募者のマイページ | 選考状況の確認・プロフィールの編集・書類のアップロード（API） | `mypage.spec.ts` |
| 分析と書き出し | ファネル、内定者・承諾者の一覧、CSV の書き出し（その場と裏で作るもの）、回数の制限 | `analytics.spec.ts`・`export-jobs.spec.ts`・`followups.spec.ts`・`unbounded-reads.spec.ts` |
| 管理 | ユーザーの追加・ロールの変更・停止、業務時間の設定、マスター（タグ） | `users.spec.ts`・`business-hours.spec.ts`・`tags.spec.ts` |

## E2E で押さえていないこと

- Google のログイン画面そのもの（エミュレーターでサインインした状態から始める）
- 本物の LINE への配信（届いたかどうか）。LIFF の画面の見た目（API までは見る）
- 媒体 RPA（`apps/rpa-worker`）。単体テストだけで、CI の `CI` で流す
- まだ作っていない機能（カレンダー・予約、紹介会社、メッセージの自動送信 など）
