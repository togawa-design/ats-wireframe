# オービット全社ルール

このファイルの正本は kanshi の `standards/claude/rules/obt-company.md` です。ここでは直さず、変えたいときは kanshi に依頼してください（ずれは kanshi の点検で見つかります）。

## 言語
- 返答・md・コミットメッセージ・コード内コメントは日本語

## 秘密
- Webhook URL・トークン・鍵・パスワードを、コード・md・コミット・ログ・チャットに書かない
- 保管は Secret Manager。サービスアカウントの鍵ファイルは作らない
- 貼られた秘密を見つけたら、再発行を勧める

## 権限・インフラ
- IAM の付与、組織ポリシー、課金設定の変更は小川さんが実行する。Claude は手順（DRY RUN つきのスクリプト）を示すまで
- GCP / Firebase / GitHub / Cloudflare の作成と設定変更は kanshi に依頼する。依頼文は `infra-check` が下書きする
- 費用が増える変更（有料プラン・有料アドオン・常時起動など）は、費用を確かめてから承認を得る。「無料」と言う前にプランと課金条件を確認する

## 確認が要る操作
- 削除、`--force`、履歴の書き換え、データの消去、本番へのデプロイは、事前に小川さんの確認を取る

## 事実の扱い
- 数字や状態を報告する前に、実測で裏取りする。誤りに気づいたら md と報告を訂正する

## 進め方（取りまとめはメインの Claude）
メインの Claude が依頼を受け、段階に分けてエージェントに任せ、結果をまとめて報告する。小さな変更は該当する段階だけでよい。

| 段階 | 任せる相手 | 残すもの |
|---|---|---|
| 1 要件と画面（並行） | `pm-requirements`・`ux-designer` | `docs/prd/`・`docs/screens/` |
| 2 設計 | `system-architect` | `docs/adr/`・`docs/data-model.md` |
| 3 実装 | プロジェクトの実装役（なければメインの Claude） | コード |
| 4 確かめる（並行） | `tester`・`security`（認証・ルール・API・個人情報に触れたとき）・`ui-check`（画面を変えたとき） | テスト・指摘 |
| 5 第三者レビュー | `reviewer` | 指摘・レビュー済みの印 |
| 6 取り次ぎ・記録 | `infra-check`（インフラに触れたとき）・`docs` | kanshi への依頼文・README・docs |

- 成果物は `docs/` に残す。会話の中だけで終わらせない
- 指摘役（`reviewer`・`security`・`ui-check`・`infra-check`）には直させない。直すのはメインの Claude か実装役
- `reviewer` には、差分の場所・目的（書いた人の主張として）・関係する文書・テストの実行方法を渡す。自分の結論は渡さない

## 品質の関門（「完了」と言う前に）
1. 型チェック・lint・テストが通っている（Stop フックが自動で確かめる）
2. `tester` が変更部分のテストを足して、通した
3. 該当するときは `security`・`ui-check` を通した
4. `reviewer` が「このまま出してよい」と判断し、レビュー済みの印を書いた（印がないと `git push`・`gh pr create` はフックで止まる。コミットを足すと印は無効）
5. PR の説明に、レビューで直したもの・見送ったものを書く。レビューの報告は全文を PR のコメントに残す（手元の絶対パス・個人情報・秘密を除いてから）
6. インフラに触れた変更は、`infra-check` の下書きを添えて kanshi に依頼した

## ブランチ・リリース（kanshi の standards/dev/git-workflow.md）
- 長く残るブランチは `main` だけ。develop・qa など環境ごとのブランチは作らない
- 作業ブランチ（`feat/` `fix/` など）から PR で main へ、squash でマージ。main は dev 環境へ自動で出る
- 本番はタグ `v*.*.*` で出す（承認つき）。戻すときは 1 つ前のタグをデプロイし直す
- 例外: すでに別の流れを決めているプロジェクト（PageLab・ats-wireframe）は、その CLAUDE.md・CONTRIBUTING.md の流れに従う

## 性能・可用性
- 件数が 10 倍になっても遅くならない設計にする（`.claude/rules/obt-performance.md`。設計で規模・計算量・予算を書く）
- サービスの区分（T1 有償で業務に使う／T2 止まっても業務は続く／T3 社内）に合わせた SLO・監視・復旧（kanshi の standards/dev/sla.md）

## 監視
- 監視の内容は `docs/monitoring.md` にまとめ、kanshi に提出する（共通ルールは kanshi の monitoring-rules.md）
