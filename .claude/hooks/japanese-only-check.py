#!/usr/bin/env python3
"""Stop フック: 直前の返答が英語中心なら止めて、日本語で書き直させる。

- コードブロック・インラインコード・URL・パスは判定から除く
- stop_hook_active のとき（書き直し中）は通す（無限ループ防止）
- 何か失敗したら通す（作業を止めない）
"""
import json
import re
import sys

# 英字がこの数以上あり、かつ日本語の文字が英字のこの割合未満なら止める
MIN_ASCII_LETTERS = 60
JP_RATIO_THRESHOLD = 0.3


def last_assistant_text(data):
    # 新しい版は Stop の入力に直前の返答が入っている
    msg = data.get("last_assistant_message")
    if isinstance(msg, str) and msg.strip():
        return msg

    path = data.get("transcript_path")
    if not path:
        return ""
    entries = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            try:
                entries.append(json.loads(line))
            except Exception:
                continue

    # 最後の「本物のユーザー発言」より後のアシスタントのテキストを集める
    texts = []
    for e in reversed(entries):
        t = e.get("type")
        m = e.get("message") or {}
        content = m.get("content")
        if t == "user":
            if isinstance(content, str):
                break
            if isinstance(content, list) and not any(
                isinstance(c, dict) and c.get("type") == "tool_result" for c in content
            ):
                break
            continue
        if t == "assistant" and isinstance(content, list):
            for c in content:
                if isinstance(c, dict) and c.get("type") == "text":
                    texts.append(c.get("text", ""))
    texts.reverse()
    return "\n".join(texts)


def strip_non_prose(text):
    text = re.sub(r"```.*?```", " ", text, flags=re.S)       # コードブロック
    text = re.sub(r"`[^`\n]*`", " ", text)                    # インラインコード
    text = re.sub(r"\]\([^)]*\)", "]", text)                  # Markdown リンクの URL
    text = re.sub(r"https?://\S+", " ", text)                 # URL
    text = re.sub(r"(?:~|\.{0,2})?/[\w.\-/@#]+", " ", text)   # パス
    text = re.sub(r"\b[\w\-]+\.(?:js|ts|vue|json|md|py|sh|html|css|rules|yml|yaml)\b", " ", text)  # ファイル名
    return text


def main():
    data = json.load(sys.stdin)
    if data.get("stop_hook_active"):
        return
    text = strip_non_prose(last_assistant_text(data))
    jp = len(re.findall(r"[぀-ヿ㐀-鿿ｦ-ﾟ]", text))
    en = len(re.findall(r"[A-Za-z]", text))
    if en >= MIN_ASCII_LETTERS and jp < en * JP_RATIO_THRESHOLD:
        print(json.dumps({
            "decision": "block",
            "reason": "日本語で書き直してください（このプロジェクトでは返答はすべて日本語。コード・コマンド・ファイル名・固有名詞だけ英語のままでよい）",
        }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
