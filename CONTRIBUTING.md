# Git運用ルール

## ブランチ構成

- `main` — 公開用。設計ドキュメント（ルートの HTML）は main から GitHub Pages に出る。main に入れても、アプリ（apps/web・apps/rpa-worker）は自動でデプロイされない（GitHub Actions はテストだけで、デプロイはしない。Cloud Build のトリガーも無い）。本番へのデプロイは、小川さんの承認を得て手で行う。
- `develop` — 統合ブランチ。作業ブランチの合流先。それ自体に紐づくデプロイ環境は今はない(Git上の統合ブランチとしてのみ使う)。消さない。
- 作業ブランチ — `develop` から切る。1作業・1ブランチ。

```
作業ブランチ ──PR(squash)──▶ develop ──PR(merge commit)──▶ main
```

## マージ方式

- 作業ブランチ → `develop`: **Squash merge**。1機能・1作業 = develop 上の1コミットになるようにする。作業中の細かい「修正」「コメント追加」などの実装途中コミットは残さない。マージしたら作業ブランチは消す。
- `develop` → `main`: **Merge commit**（`gh pr merge --merge`）。squash にすると main にだけ別のコミットができ、develop と main の履歴がずれて、次の develop → main で衝突しやすくなるため。develop の各コミットはすでに作業ごとに 1 つにまとまっている。
  - 誤って squash で入れてしまったら、main → develop の PR を作り、**Merge commit** で develop に戻す（中身は同じなのでファイルは変わらず、履歴だけがそろう）。履歴の書き換えや force-push はしない。
- どの PR も、push・PR の前に `reviewer` のレビュー済みの印が要る（フックで止まる。develop → main も同じ）。

## ブランチ名

種類を表す接頭辞（`feature/`・`fix/`・`chore/`・`docs/` など）のあとに、英語の短いスラッグを付ける(例: `feature/web-app-step0-step1`, `chore/prisma-7`, `docs/adr-dependency-majors`)。コミットメッセージは従来通り日本語の自由記述でよい(Conventional Commitsのような形式は強制しない)。

## 完了の定義との関係

[TESTING.md](apps/web/TESTING.md) の「完了の定義」(実装+UT+ハッピーパスE2E)を満たしてから `develop` へのPRを出す。

## 今後の課題(未着手)

- GitHub上でのbranch protection(main/developへの直push禁止、PR必須化)は未設定。設定する場合は別途対応する。
- CI(GitHub Actions)導入後は、PRのマージ条件に「テストが通ること」を追加する。
