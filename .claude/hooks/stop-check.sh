#!/usr/bin/env bash
# Stop フック: 終わる前に型チェック・lint・テストを実行し、落ちていたら続けて直させる（オービット標準）。
# 正本は kanshi の standards/claude/hooks/stop-check.sh。
# - 変更がなければ何もしない
# - package.json にあるスクリプト（typecheck / lint / test）だけを実行する
# - 続けて直させるのは 1 回まで（stop_hook_active が true なら止める。Claude Code 側にも 8 回の上限あり）
set -u
INPUT="$(cat)"
ACTIVE="$(printf '%s' "$INPUT" | python3 -c 'import json,sys
try: print(str(json.load(sys.stdin).get("stop_hook_active", False)).lower())
except Exception: print("false")')"
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

# 変更がなければ確認しない
if git rev-parse --git-dir >/dev/null 2>&1; then
  if git diff --quiet HEAD -- 2>/dev/null && [ -z "$(git ls-files --others --exclude-standard)" ]; then
    exit 0
  fi
fi
[ -f package.json ] || exit 0

SCRIPTS="$(python3 -c 'import json
s=json.load(open("package.json")).get("scripts",{})
print(" ".join(k for k in ("typecheck","lint","test") if k in s))')"
[ -n "$SCRIPTS" ] || exit 0

# npm 自体が動かない（環境の故障）ときは止めない。故障を伝えるだけにする
if ! npm --version >/dev/null 2>&1; then
  echo "[オービット標準] npm が動かないため、終わる前の確認を飛ばしました。node の環境を直す必要があります" >&2
  exit 0
fi

FAILED=""
LOG="$(mktemp)"
for s in $SCRIPTS; do
  if [ "$s" = "test" ]; then
    CI=1 npm run -s test >>"$LOG" 2>&1 || FAILED="${FAILED} ${s}"
  else
    npm run -s "$s" >>"$LOG" 2>&1 || FAILED="${FAILED} ${s}"
  fi
done

if [ -n "$FAILED" ]; then
  if [ "$ACTIVE" = "true" ]; then
    # 2 回目は止めない（無限に回さない）。落ちていることだけ伝える
    echo "[オービット標準] まだ落ちています:${FAILED}。完了とは言わず、落ちていることを報告してください" >&2
    rm -f "$LOG"; exit 0
  fi
  {
    echo "[オービット標準] 終わる前の確認で落ちました:${FAILED}。直してから終えてください。直せない場合は理由を報告してください。"
    echo "--- 出力の末尾 ---"
    tail -n 40 "$LOG"
  } >&2
  rm -f "$LOG"; exit 2
fi
rm -f "$LOG"; exit 0
