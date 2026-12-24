#!/usr/bin/env python3
"""PreToolUse フック: 危ない操作と秘密の書き込みを止める（オービット標準）。

正本は kanshi の standards/claude/hooks/guard.py。止めた理由は Claude に渡り、
小川さんへの確認や kanshi への依頼に切り替えさせる。
"""
import json
import re
import sys

# 止める（deny）: 小川さん・kanshi が行う操作
DENY_BASH = [
    (r"\bgit\s+push\b.*(--force\b|--force-with-lease\b|\s-f\b)", "force push は禁止です。小川さんに確認してください"),
    (r"\b(add|remove|set)-iam-policy(-binding)?\b", "IAM の変更は小川さんが行います。手順をスクリプトにして示してください"),
    (r"\bgcloud\s+(organizations|resource-manager\s+org-policies|billing)\b.*\b(set|update|link|unlink|enable|disable|delete)\b", "組織ポリシー・課金の変更はしません"),
    (r"\b(firebase\s+deploy|gcloud\s+.*deploy)\b.*\bprod\b", "本番へのデプロイは小川さんの確認が要ります"),
    (r"\bgcloud\s+iam\s+service-accounts\s+keys\s+create\b", "サービスアカウントの鍵ファイルは作りません"),
]
# 確認する（ask）: 消す・戻せない操作
ASK_BASH = [
    (r"\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r", "まとめて消す操作です"),
    (r"\bgit\s+(reset\s+--hard|clean\s+-[a-zA-Z]*f|stash\s+(drop|clear)|branch\s+-D)\b", "戻せない git 操作です"),
    (r"\b(gcloud|firebase|gsutil|gh)\b.*\b(delete|destroy|rm)\b", "クラウド・GitHub の削除操作です"),
]
# 書き込ませないファイル
SECRET_PATH = re.compile(
    r"(^|/)\.env(\.[\w.-]+)?$|\.pem$|\.p12$|\.key$|(-key|_key|credentials|service-account[\w-]*)\.json$",
    re.IGNORECASE,
)
SAFE_PATH = re.compile(r"\.env\.(example|sample|template)$", re.IGNORECASE)
# 秘密らしい文字列（値そのもの）
SECRET_TEXT = [
    (r"-----BEGIN [A-Z ]*PRIVATE KEY-----", "秘密鍵"),
    (r"\"private_key\"\s*:\s*\"-----BEGIN", "サービスアカウントの鍵"),
    (r"\bsk-ant-[A-Za-z0-9_-]{20,}", "Anthropic の API キー"),
    (r"\b(ghp|gho|ghs|ghu)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}", "GitHub のトークン"),
    (r"\bxox[abposr]-[A-Za-z0-9-]{10,}", "Slack のトークン"),
    (r"hooks\.slack\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]+", "Slack の Webhook URL"),
    (r"\bAKIA[0-9A-Z]{16}\b", "AWS のアクセスキー"),
    (r"\bsk_live_[A-Za-z0-9]{20,}", "Stripe の本番キー"),
]


def decide(decision, reason):
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": decision,
            "permissionDecisionReason": f"[オービット標準] {reason}",
        }
    }, ensure_ascii=False))
    sys.exit(0)


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        sys.exit(0)  # 読めない入力では止めない
    tool = data.get("tool_name", "")
    inp = data.get("tool_input") or {}

    if tool == "Bash":
        cmd = inp.get("command", "")
        for pat, why in DENY_BASH:
            if re.search(pat, cmd):
                decide("deny", why)
        for pat, why in ASK_BASH:
            if re.search(pat, cmd):
                decide("ask", why)
        sys.exit(0)

    if tool in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
        path = inp.get("file_path") or inp.get("notebook_path") or ""
        if SECRET_PATH.search(path) and not SAFE_PATH.search(path):
            decide("deny", f"秘密を入れるファイル（{path.rsplit('/', 1)[-1]}）には書きません。Secret Manager を使ってください")
        texts = [inp.get("content", ""), inp.get("new_string", ""), inp.get("new_source", "")]
        texts += [e.get("new_string", "") for e in inp.get("edits", []) if isinstance(e, dict)]
        blob = "\n".join(t for t in texts if isinstance(t, str))
        for pat, what in SECRET_TEXT:
            if re.search(pat, blob):
                decide("deny", f"{what}らしい値を書こうとしています。値は Secret Manager に置き、コードには名前だけ書いてください")
    sys.exit(0)


if __name__ == "__main__":
    main()
