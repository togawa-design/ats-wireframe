#!/usr/bin/env bash
# require-review.sh（レビューの関門）の確認。実行: bash .claude/hooks/require-review.test.sh
# 一時リポジトリ A（HEAD に印あり。other ブランチ・タグは印なし）と B（印なし）を作って、
# フックが止める（2）か通す（0）かを見る。本物の push はしない。
set -u
H="$(cd "$(dirname "$0")" && pwd)/require-review.sh"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
for r in A B; do
  git init -q -b main "$T/$r"
  git -C "$T/$r" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m init
done
git -C "$T/A" branch other
git -C "$T/A" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m second
mkdir -p "$T/A/.git/claude-review"
touch "$T/A/.git/claude-review/$(git -C "$T/A" rev-parse HEAD)"
A=$T/A
B=$T/B
G=git
P=push
GH="gh pr create"
fail=0

t() { # 期待値 cwd コマンド
  local exp=$1 cwd=$2 cmd=$3 got
  got=$(jq -n --arg c "$cmd" --arg w "$cwd" '{cwd:$w, tool_input:{command:$c}}' | "$H" 2>/dev/null; echo $?)
  got=${got##*$'\n'}
  if [ "$got" = "$exp" ]; then
    echo "ok   $exp  $cmd"
  else
    echo "FAIL want=$exp got=$got  [cwd=${cwd##*/}] $cmd"
    fail=1
  fi
}
raw() { # 期待値 名前 PATH 入力
  local got
  got=$(printf '%s' "$4" | PATH=$3 /bin/bash "$H" 2>/dev/null; echo $?)
  got=${got##*$'\n'}
  if [ "$got" = "$1" ]; then echo "ok   $1  ($2)"; else echo "FAIL want=$1 got=$got ($2)"; fail=1; fi
}

echo "--- 印のある A は通る"
t 0 "$A" "$G $P origin main"
t 0 "$A" "$G $P -u origin HEAD"
t 0 "$A" "$GH --title x --body y"
t 0 "$A" "$G $P origin HEAD:refs/heads/x"
t 0 "$A" "$G $P origin :old-branch"
t 0 "$A" "ls -la"

echo "--- 印の無い B は止まる（書き方の違い）"
t 2 "$B" "$G $P"
t 2 "$B" "$G $P --dry-run"
t 2 "$B" "$G -c http.x=y $P"
t 2 "$B" "$G --no-pager $P"
t 2 "$B" "export X=1; $G $P"
t 2 "$B" "$GH --title x"
t 2 "$B" "$GH  -R o/r"
t 2 "$B" "command $G $P"
t 2 "$B" "git log | cat; $G $P"
t 2 "$B" "true & $G $P"
t 2 "$B" "! $G $P"
t 2 "$B" "time $G $P"
t 2 "$B" "timeout 60 $G $P"
t 2 "$B" "nohup $G $P"
t 2 "$B" "/usr/bin/git $P"
t 2 "$B" "env -i PATH=/usr/bin $G $P"
t 2 "$B" "bash -c '$G $P'"
t 2 "$B" "eval '$G $P'"
t 2 "$B" "ls
$G $P"
t 2 "$B" "$G \\
  $P"

echo "--- 作業フォルダ（cwd・cd・-C・--git-dir）"
t 2 "$A" "$G -C $B $P"
t 2 "$A" "$G -C$B $P"
t 2 "$A" "$G -C \"$B\" $P"
t 2 "$A" "cd $B && $G $P"
t 2 "$A" "export X=1; cd $B && $G $P"
t 2 "$A" "$G --git-dir=$B/.git --work-tree=$B $P"
t 2 "$A" "GIT_DIR=$B/.git $G $P"
t 0 "$B" "cd $A && $G $P"
t 0 "$B" "$G -C $A $P"

echo "--- push するもの（今いないブランチ・まとめて push）"
t 2 "$A" "$G $P origin other"
t 2 "$A" "$G $P origin other:main"
t 2 "$A" "$GH --head other"
t 2 "$A" "$G $P --all origin"
t 2 "$A" "$G $P --mirror origin"
t 2 "$A" "$G $P --tags origin"
t 2 "$A" "$G $P origin 'refs/heads/*:refs/heads/*'"
t 2 "$A" "$G $P origin no-such-branch"

echo "--- 文字として含むだけのものは通る"
t 0 "$B" "echo \"$G $P\""
t 0 "$B" "grep -n \"$GH\" README.md"
t 0 "$B" "$G commit -m \"then $G $P later\""
t 0 "$B" "$G commit -m \"fix; $G $P later\""
t 0 "$B" "$G log --grep=$P"
t 0 "$B" "$G commit -F - <<'EOF'
title

$G $P origin x
$GH --title y
EOF"
t 0 "$B" "$G commit -m \"\$(cat <<'EOF'
title

$G $P origin x
EOF
)\""

echo "--- コメント・制御構文・コマンド置換・シェルへの本文"
t 2 "$B" "# push the branch
$G $P"
t 2 "$B" "ls # note
$G $P"
t 2 "$B" "echo a#b; $G $P"
t 0 "$B" "ls # then $G $P"
t 2 "$B" "if $G $P; then echo ok; fi"
t 2 "$B" "while $G $P; do break; done"
t 2 "$B" "echo \"\$($G $P)\""
t 2 "$B" "echo \$($G $P)"
t 2 "$B" "echo \`$G $P\`"
t 2 "$B" "bash <<'X'
$G $P
X"
t 2 "$B" "bash <<< '$G $P'"
t 2 "$B" "gh pr new --title x"
t 2 "$B" "sudo $G $P"
t 2 "$B" "echo x | xargs $G $P"
t 2 "$A" "export GIT_DIR=$B/.git; $G $P"
t 2 "$B" "(cd $A); $G $P"
t 0 "$B" "(cd $A && $G $P)"
t 0 "$A" "$G $P origin --delete gone"
t 0 "$B" "echo '<<X'; ls"
t 2 "$B" "echo '<<X'; $G $P"
t 0 "$B" "$G commit -m \"\$(cat <<'MSG'
don't (stop) here; $G $P origin x
MSG
)\""
t 2 "$B" "$G commit -m \"\$(cat <<'MSG'
title
MSG
)\" && $G $P"
t 2 "$B" "echo $G $P"

echo "--- リダイレクト付き・env -S・想定外の入力"
t 0 "$A" "$G $P -u origin main 2>&1"
t 0 "$A" "$G $P origin main 2>&1 | tail -5"
t 0 "$A" "$G $P --set-upstream origin main 2> err.txt"
t 0 "$A" "$G $P origin main >/dev/null 2>&1"
t 2 "$B" "$G $P -u origin main 2>&1"
t 2 "$B" "env -S '$G $P'"
t 2 "$B" "$G $P origin 'a$(printf '\001')b'"

echo "--- 入力が読めない・python3 が無い"
NB=$T/nopy
mkdir -p "$NB"
for c in cat grep dirname; do ln -s "$(command -v $c)" "$NB/$c"; done
raw 2 "壊れた JSON に push" "$PATH" "{bad json $G $P"
raw 0 "壊れた JSON" "$PATH" "{bad json"
raw 2 "python3 無しで push" "$NB" "{\"tool_input\":{\"command\":\"$G $P\"}}"
raw 0 "python3 無しで ls" "$NB" '{"tool_input":{"command":"ls"}}'

if [ $fail = 0 ]; then echo "ALL-OK"; else echo "SOME-FAILED"; exit 1; fi
