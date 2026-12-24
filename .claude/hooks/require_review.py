"""PreToolUse(Bash) フックの判定部分。入口は require-review.sh。

Claude が git push / gh pr create を実行する前に、push するコミットに
code-reviewer の「レビュー済みの印」（<git common dir>/claude-review/<sha>）があるかを確かめる。
終了コード 2 = 止める（理由は stderr）、0 = 通す。

方針: うっかりの push を止めるためのもの。判定できない形は止める側に倒す。
  - 引用符・コメント・ヒアドキュメントの本文に書かれているだけの文字は対象外
  - それ以外の場所に push らしい文字があるのに、push として確かめられなかったら止める（安全網）
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys

PUSH_RE = re.compile(r"(^|[^\w-])git(\s+-\S+(\s+[^-\s]\S*)?)*\s+push([^\w-]|$)")
PR_RE = re.compile(r"(^|[^\w-])gh\s+pr\s+(create|new)([^\w-]|$)")
OPERATOR_CHARS = set(";&|()<>")
SHELLS = {"bash", "sh", "zsh", "dash"}
# 先頭に付いても後ろのコマンドをそのまま実行する語
PREFIX_WORDS = {
    "!", "{", "then", "do", "else", "if", "elif", "while", "until",
    "time", "nohup", "exec", "command", "builtin", "noglob", "sudo", "xargs", "nice",
}
ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
WORD_START = set(" \t\n;&|()<>")


class Unsupported(Exception):
    """関門で確かめられない形。止める。"""


def looks_like_push(text: str) -> bool:
    text = text.replace("\\\n", " ")  # 行末の \ による継続
    return bool(PUSH_RE.search(text) or PR_RE.search(text))


def find_close(s: str, i: int, close: str) -> int:
    """s[i] から、対応する close（")" か "`"）の位置を返す。引用符の中は数えない。"""
    depth = 0
    q = None
    while i < len(s):
        c = s[i]
        if c == "\\" and q != "'":
            i += 2
            continue
        if q:
            if c == q:
                q = None
        elif s.startswith("<<", i) and not s.startswith("<<<", i):
            # ヒアドキュメント: 本文（アポストロフィや括弧を含みうる）を読み飛ばす
            m = re.match(r"<<(-?)\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2", s[i:])
            if m:
                j = s.find("\n", i)
                if j < 0:
                    raise Unsupported("ヒアドキュメントが閉じていません")
                i = j + 1
                while i < len(s):
                    j = s.find("\n", i)
                    line = s[i:] if j < 0 else s[i:j]
                    i = len(s) if j < 0 else j + 1
                    if (line.lstrip("\t") if m.group(1) else line) == m.group(3):
                        break
                continue
        elif c in "'\"":
            q = c
        elif close == ")" and c == "(":
            depth += 1
        elif c == close:
            if depth == 0:
                return i
            depth -= 1
        i += 1
    raise Unsupported("括弧かバッククォートが閉じていません")


def scan(cmd: str) -> tuple[str, str, list[str]]:
    """コマンドを 1 文字ずつ読み、次の 3 つを返す。
    body: コメントとヒアドキュメントの本文を除いたコマンド（shlex に渡す）
    bare: body から、さらに引用符の中身を空白にしたもの（安全網の判定に使う）
    subs: 中で実行されるコマンド（$( ) とバッククォートの中身、シェルに渡すヒアドキュメントの本文）
    """
    body: list[str] = []
    bare: list[str] = []
    subs: list[str] = []
    pending: list[tuple[str, bool, bool]] = []  # (終わりの語, <<- か, シェルに渡すか)
    line_start = 0
    q = None
    i = 0
    n = len(cmd)

    def emit(text: str, hidden: bool = False) -> None:
        body.append(text)
        bare.append(re.sub(r"[^\n]", " ", text) if hidden else text)

    while i < n:
        c = cmd[i]
        if q == "'":
            j = cmd.find("'", i)
            if j < 0:
                raise Unsupported("引用符が閉じていません")
            emit(cmd[i:j], hidden=True)
            emit("'")
            q = None
            i = j + 1
            continue
        if c == "\\" and i + 1 < n:
            emit(cmd[i : i + 2], hidden=q == '"')
            i += 2
            continue
        if c == "`" or (c == "$" and cmd.startswith("$(", i) and not cmd.startswith("$((", i)):
            start = i + (1 if c == "`" else 2)
            end = find_close(cmd, start, "`" if c == "`" else ")")
            subs.append(cmd[start:end])
            emit(cmd[i : end + 1], hidden=True)
            i = end + 1
            continue
        if q == '"':
            if c == '"':
                q = None
                emit(c)
            else:
                emit(c, hidden=True)
            i += 1
            continue
        # ここから引用符の外
        if c in "'\"":
            q = c
            emit(c)
            i += 1
            continue
        if c == "#" and (i == 0 or cmd[i - 1] in WORD_START):
            j = cmd.find("\n", i)
            i = n if j < 0 else j
            continue
        if cmd.startswith("<<<", i):
            emit("<<<")
            i += 3
            continue
        if cmd.startswith("<<", i):
            m = re.match(r"<<(-?)\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\2", cmd[i:])
            if m:
                words = re.split(r"[\s;&|()]+", cmd[line_start:i])
                to_shell = any(os.path.basename(w) in SHELLS for w in words if w)
                pending.append((m.group(3), m.group(1) == "-", to_shell))
                emit(m.group(0))
                i += m.end()
                continue
        if c == "\n":
            emit(c)
            i += 1
            # ヒアドキュメントの本文を読み飛ばす
            for delim, dash, to_shell in pending:
                lines: list[str] = []
                while i < n:
                    j = cmd.find("\n", i)
                    line = cmd[i:] if j < 0 else cmd[i:j]
                    i = n if j < 0 else j + 1
                    if (line.lstrip("\t") if dash else line) == delim:
                        break
                    lines.append(line)
                if to_shell:
                    subs.append("\n".join(lines))
            pending = []
            line_start = i
            continue
        emit(c)
        i += 1
    if q:
        raise Unsupported("引用符が閉じていません")
    return "".join(body), "".join(bare), subs


def tokenize(body: str) -> list[str]:
    text = body.replace("\\\n", " ").replace("\n", " ; ")
    lex = shlex.shlex(text, posix=True, punctuation_chars=";&|()<>")
    lex.whitespace_split = True
    lex.commenters = ""
    try:
        return list(lex)
    except ValueError as e:
        raise Unsupported(f"コマンドを解釈できません（{e}）")


def resolve_dir(base: str, p: str) -> str:
    p = os.path.expanduser(p)
    p = p if os.path.isabs(p) else os.path.join(base, p)
    return os.path.realpath(p) if os.path.isdir(p) else base


class Checker:
    def __init__(self, cwd: str) -> None:
        self.dir = cwd
        self.env: dict[str, str] = {}  # export で付けた GIT_* 変数
        self.missing: list[str] = []
        self.found = 0

    # --- git の呼び出し ---
    def git(self, d: str, env: dict[str, str], *args: str) -> str | None:
        try:
            r = subprocess.run(
                ["git", "-C", d, *args],
                capture_output=True, text=True, timeout=5, env={**os.environ, **env},
            )
        except (OSError, subprocess.TimeoutExpired):
            return None
        return r.stdout.strip() if r.returncode == 0 else None

    def check(self, d: str, env: dict[str, str], ref: str) -> None:
        sha = self.git(d, env, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")
        if sha is None:
            raise Unsupported(f"push するもの「{ref}」がコミットとして解決できません（{d}）")
        common = self.git(d, env, "rev-parse", "--path-format=absolute", "--git-common-dir")
        if common is None:
            raise Unsupported(f"git のディレクトリが分かりません（{d}）")
        marker = os.path.join(common, "claude-review", sha)
        line = f"  - {ref}（コミット: {sha[:8]}、印: {marker}）"
        if not os.path.isfile(marker) and line not in self.missing:
            self.missing.append(line)

    def check_all_branches(self, d: str, env: dict[str, str]) -> None:
        out = self.git(d, env, "for-each-ref", "--format=%(refname:short)", "refs/heads")
        if out is None:
            raise Unsupported(f"ブランチの一覧が取れません（{d}）")
        for b in out.splitlines():
            self.check(d, env, b)

    # --- コマンドの解釈 ---
    def run(self, cmd: str, depth: int = 0) -> None:
        if depth > 4:
            raise Unsupported("入れ子が深すぎます")
        before = self.found
        body, bare, subs = scan(cmd)
        for s in subs:
            if looks_like_push(s):
                self.run(s, depth + 1)
        dir_stack: list[str] = []
        seg: list[str] = []
        herestring_to_shell = False
        for t in tokenize(body) + [";"]:
            if t and set(t) <= OPERATOR_CHARS:
                if t[0] in "<>" and seg and seg[-1].isdigit():
                    seg.pop()  # 2>&1 などのファイル記述子の番号は引数ではない
                head = self.segment(seg, depth) if seg else None
                seg = []
                herestring_to_shell = t.endswith("<<<") and head in SHELLS
                for ch in t:
                    if ch == "(":
                        dir_stack.append(self.dir)
                    elif ch == ")" and dir_stack:
                        self.dir = dir_stack.pop()  # サブシェルの中の cd は外に持ち出さない
                continue
            if herestring_to_shell:
                herestring_to_shell = False
                if looks_like_push(t):
                    self.run(t, depth + 1)
                continue
            seg.append(t)
        # 安全網: 引用符の外に push らしい文字があるのに、push として確かめられなかった
        if looks_like_push(bare) and self.found == before:
            raise Unsupported("push / PR 作成らしいコマンドですが、どのコミットを push するか判定できません。"
                              "`git push <remote> <branch>` の形で、単独のコマンドとして実行してください")

    def segment(self, w: list[str], depth: int) -> str | None:
        env = dict(self.env)
        i = 0
        while i < len(w):
            t = w[i]
            base = os.path.basename(t)
            if ASSIGN_RE.match(t):
                k, v = t.split("=", 1)
                env[k] = v
                i += 1
            elif t in PREFIX_WORDS or base in PREFIX_WORDS:
                i += 1
                while i < len(w) and w[i].startswith("-") and base in ("sudo", "xargs", "nice"):
                    i += 1
            elif base == "env":
                i += 1
                while i < len(w) and (w[i].startswith("-") or ASSIGN_RE.match(w[i])):
                    if w[i] == "-S" and i + 1 < len(w):
                        if looks_like_push(w[i + 1]):
                            self.run(w[i + 1], depth + 1)
                        i += 1
                    elif w[i] in ("-u", "-C"):
                        i += 1
                    elif ASSIGN_RE.match(w[i]):
                        k, v = w[i].split("=", 1)
                        env[k] = v
                    i += 1
            elif base == "timeout":
                i += 1
                while i < len(w) and w[i].startswith("-"):
                    i += 2 if w[i] in ("-s", "-k", "--signal", "--kill-after") else 1
                i += 1  # 秒数
            else:
                break
        if i >= len(w):
            return None
        head = os.path.basename(w[i])
        args = w[i + 1 :]
        if head in ("cd", "pushd"):
            self.dir = resolve_dir(self.dir, args[0]) if args and args[0] != "-" else os.path.expanduser("~")
        elif head == "export":
            for a in args:
                if ASSIGN_RE.match(a) and a.startswith("GIT_"):
                    k, v = a.split("=", 1)
                    self.env[k] = os.path.join(self.dir, v) if k in ("GIT_DIR", "GIT_WORK_TREE") else v
        elif head in SHELLS or head == "eval":
            inner = ""
            if head == "eval":
                inner = " ".join(args)
            else:
                for j, a in enumerate(args):
                    if re.fullmatch(r"-[a-z]*c[a-z]*", a):
                        inner = args[j + 1] if j + 1 < len(args) else ""
                        break
            if inner and looks_like_push(inner):
                self.run(inner, depth + 1)
        elif head == "git":
            self.git_cmd(args, env)
        elif head == "gh":
            self.gh_cmd(args)
        return head

    def git_cmd(self, a: list[str], env: dict[str, str]) -> None:
        d = self.dir
        genv = {k: (os.path.join(d, v) if k in ("GIT_DIR", "GIT_WORK_TREE") else v)
                for k, v in env.items() if k.startswith("GIT_")}
        j = 0
        while j < len(a) and a[j].startswith("-"):
            t = a[j]
            if t == "-C" and j + 1 < len(a):
                d = resolve_dir(d, a[j + 1]); j += 2
            elif t.startswith("-C"):
                d = resolve_dir(d, t[2:]); j += 1
            elif t in ("-c", "--namespace", "--exec-path") and j + 1 < len(a):
                j += 2
            elif t in ("--git-dir", "--work-tree") and j + 1 < len(a):
                genv["GIT_DIR" if t == "--git-dir" else "GIT_WORK_TREE"] = os.path.join(d, a[j + 1]); j += 2
            elif t.startswith("--git-dir="):
                genv["GIT_DIR"] = os.path.join(d, t.split("=", 1)[1]); j += 1
            elif t.startswith("--work-tree="):
                genv["GIT_WORK_TREE"] = os.path.join(d, t.split("=", 1)[1]); j += 1
            else:
                j += 1
        if j >= len(a) or a[j] != "push":
            return
        self.found += 1
        pos: list[str] = []
        deleting = False
        k = j + 1
        while k < len(a):
            t = a[k]
            if t in ("--tags", "--follow-tags", "--mirror"):
                raise Unsupported(f"{t} 付きの push は関門で確かめられません。ブランチを指定して push してください")
            if t in ("--all", "--branches"):
                self.check_all_branches(d, genv)
            elif t in ("-d", "--delete"):
                deleting = True  # リモートのブランチ削除。送るコミットは無い
            elif t in ("-o", "--push-option", "--repo", "--receive-pack", "--exec"):
                k += 1
            elif not t.startswith("-"):
                pos.append(t)
            k += 1
        if deleting:
            return
        refs = pos[1:]
        if not refs:
            self.check(d, genv, "HEAD")
        for r in refs:
            src = r.lstrip("+").split(":", 1)[0]
            if "*" in r:
                self.check_all_branches(d, genv)
            elif src:  # 「:branch」はリモートのブランチ削除なので対象外
                self.check(d, genv, src)

    def gh_cmd(self, a: list[str]) -> None:
        if len(a) < 2 or a[0] != "pr" or a[1] not in ("create", "new"):
            return
        self.found += 1
        ref = "HEAD"
        k = 2
        while k < len(a):
            t = a[k]
            if t in ("-H", "--head") and k + 1 < len(a):
                ref = a[k + 1].split(":")[-1]; k += 2; continue
            if t.startswith("--head="):
                ref = t.split("=", 1)[1].split(":")[-1]
            k += 1
        self.check(self.dir, {}, ref)


def block(msg: str) -> None:
    print(msg, file=sys.stderr)
    sys.exit(2)


def main() -> None:
    raw = sys.stdin.read()
    try:
        data = json.loads(raw)
        cmd = str((data.get("tool_input") or {}).get("command") or "")
        cwd = str(data.get("cwd") or "")
    except (ValueError, AttributeError):
        if looks_like_push(raw):
            block("レビューの関門: フックへの入力が読めないため、push / PR 作成かを確かめられません。")
        sys.exit(0)

    if not looks_like_push(cmd):
        sys.exit(0)

    start = cwd or os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()
    c = Checker(start)
    try:
        c.run(cmd)
    except Unsupported as e:
        block(f"レビューの関門: {e}。")
    except Exception as e:  # 想定外でも、push らしいコマンドなので止める側に倒す
        block(f"レビューの関門: コマンドを判定できませんでした（{type(e).__name__}）。")
    if c.missing:
        block(
            "レビュー済みの印がありません。\n"
            + "\n".join(c.missing)
            + "\ncode-reviewer エージェントでこのコミットをレビューし、「問題なし」の判断で印が書かれてから、もう一度実行してください。"
        )
    sys.exit(0)


if __name__ == "__main__":
    main()
