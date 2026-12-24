#!/usr/bin/env bash
# PreToolUse(Bash) フック: Claude が git push / gh pr create を実行する前に、
# push するコミットを code-reviewer エージェントが「問題なし」と判断した印があるかを確かめる。
# 印が無ければ止める（終了コード 2。理由は stderr で Claude に返る）。判定は require_review.py。
#
# 印: <git の共通ディレクトリ>/claude-review/<コミット ID>（.git の中なので Git の管理外）
#   書くのは code-reviewer エージェントの役目（.claude/agents/code-reviewer.md）。仕組みで強制はしていない（運用の約束）。
# 対象外: このフックは Claude Code の Bash ツールにだけ効く。人が手で push するときは止まらない。
# 確認: bash .claude/hooks/require-review.test.sh
set -u

input=$(cat)
here=$(cd "$(dirname "$0")" && pwd)

if command -v python3 >/dev/null 2>&1; then
  printf '%s' "$input" | python3 "$here/require_review.py"
  exit $?
fi

# python3 が無いときは、push らしい文字があれば止める（失敗したら通す、にしない）
if printf '%s' "$input" | grep -Eq '(^|[^[:alnum:]_-])git([[:space:]]+-[^[:space:]]+([[:space:]]+[^-[:space:]][^[:space:]]*)?)*[[:space:]]+push([^[:alnum:]_-]|$)|(^|[^[:alnum:]_-])gh[[:space:]]+pr[[:space:]]+create([^[:alnum:]_-]|$)'; then
  echo "レビューの関門: python3 が見つからないため、push / PR 作成かを確かめられません。" >&2
  exit 2
fi
exit 0
