#!/usr/bin/env python3
"""設計ドキュメント（GitHub Pages の HTML とリポジトリの md）を、claude.ai の artifact 用 HTML に変換する。

- 元の HTML は内容とデザインをそのまま使い、上のナビだけを artifact どうしのリンクに差し替える
- md は、設計ドキュメントと同じ見た目の HTML に変換する（見出し 2 ごとに白いカード）
- 表とコードは横にはみ出さないよう、スクロールする枠で包む

使い方:
  python build.py OUT_DIR            # artifacts.json の URL でリンクを張って OUT_DIR に書き出す
artifacts.json（このフォルダ、git 管理外）に {key: artifact の URL} を置く。無い key は GitHub Pages / GitHub へのリンクになる。
md の変換には markdown パッケージが要る（pip install markdown）。
"""
import html
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
PAGES = "https://togawa-design.github.io/ats-wireframe/"
BLOB = "https://github.com/togawa-design/ats-wireframe/blob/develop/"

# key, 元ファイル, ナビの表示名, 種類, 検索用の説明
DOCS = [
    ("portal", None, "資料の目次", "portal", ""),
    ("architecture", "architecture.html", "アーキテクチャ", "html",
     "採用管理システム（ATS）のアーキテクチャ概要。システム構成、使う技術、外部サービス、環境の分け方を図と表でまとめた設計書。"),
    ("dataflow", "dataflow.html", "データフロー", "html",
     "ATS のデータフロー設計。データの流れ、LIFF のトークンの流れ、認証・権限の流れ、ERD を図で示した設計書。"),
    ("roadmap", "roadmap.html", "ロードマップ", "html",
     "ATS の開発ロードマップ。Phase 1〜3 の機能の分け方、データを作る順序、ガントチャートのスケジュール。"),
    ("monitoring", "docs/monitoring.md", "監視台帳", "md",
     "ATS の監視台帳。プロジェクト、公開エンドポイント、Rules、サービスアカウント、シークレット、ログ、アラート、使用技術、バックアップ、未達項目、障害記録を表でまとめた台帳。"),
    ("security", "security.html", "セキュリティ", "html",
     "ATS のセキュリティ設計書。認証、権限、個人情報の扱い、通信と保存の暗号化、監査ログなどの設計。"),
    ("table", "table-spec.html", "テーブル定義", "html",
     "ATS のテーブル定義書。テーブルごとのカラム、型、制約、リレーションを表でまとめた DB 設計書。"),
    ("requirements", "requirements.html", "要件定義", "html",
     "ATS の要件定義書。機能要件（FR）の一覧と優先度、新卒・中途の区分、非機能要件、未確定事項をタブで切り替えて見る。"),
    ("rpa", "media-rpa-poc.html", "媒体RPA検証", "html",
     "求人媒体の応募データを RPA で自動取込できるかの技術検証メモ。媒体ごとのログイン方式、セッションの再利用、抽出の状況、次の作業を表でまとめる。"),
    ("integration", "integration-spec.html", "外部連携", "html",
     "ATS の外部連携仕様書。LINE、求人媒体、Salesforce、ガルーン、メールなど外部サービスとの連携方式とデータ項目。"),
    ("screen", "screen-spec.html", "画面仕様", "html",
     "ATS の画面仕様書。管理画面の画面ごとの項目、操作、表示条件、権限を表でまとめた画面設計書。"),
    ("wireframe", "index.html", "管理画面WF", "html",
     "ATS の管理画面のワイヤーフレーム。サイドバーから画面を切り替えて、ダッシュボード、応募者一覧、選考、LINE、分析などの画面構成を見るモックアップ。"),
    ("liff", "liff-wireframe.html", "LIFF WF", "html",
     "ATS の学生向け LIFF アプリのワイヤーフレーム。LINE から開くマイページ、登録、アンケートなどのスマホ画面のモックアップ。"),
    ("agency", "agency-wireframe.html", "エージェントWF", "html",
     "ATS の紹介会社（エージェント）向け画面のワイヤーフレーム。学生の登録フォームと選考状況のポータルのモックアップ。"),
    ("testing", "apps/web/TESTING.md", "テスト方針", "md",
     "ATS 本体のテスト方針。完了の定義、UT（Vitest）と E2E（Playwright）の書き方、認証エミュレータ、シナリオテストの方針。"),
]
EXTRA_MD = {"testing": ["apps/web/e2e/scenarios/README.md"]}

TITLES = {
    "monitoring": "ATS 監視台帳",
    "testing": "ATS テスト方針",
}


def load_urls():
    p = HERE / "artifacts.json"
    return json.loads(p.read_text()) if p.exists() else {}


def fallback_url(key):
    for k, src, *_ in DOCS:
        if k == key and src:
            return PAGES + src if src.endswith(".html") else BLOB + src
    return PAGES


def last_updated(src):
    out = subprocess.run(["git", "log", "-1", "--format=%ad", "--date=short", "--", src],
                         cwd=ROOT, capture_output=True, text=True).stdout.strip()
    return out or "—"


def nav(urls, current, src):
    links = []
    for k, s, label, kind, _ in DOCS:
        u = urls.get(k) or fallback_url(k)
        cls = ' class="on"' if k == current else ""
        links.append(f'<a href="{html.escape(u)}"{cls}>{html.escape(label)}</a>')
    where = PAGES + src if src.endswith(".html") else BLOB + src
    meta = (f'<span class="src">最終更新 {last_updated(src)} ・ '
            f'<a href="{html.escape(where)}">{"GitHub Pages" if src.endswith(".html") else "リポジトリの md"}</a></span>')
    return f'<nav class="artnav" aria-label="ATS の資料"><span class="brand">ATS設計ドキュメント</span>{"".join(links)}{meta}</nav>'


NAV_CSS = """
<style id="artifact-common">
:root{color-scheme:light}
html,body{background:#E9EDEF}
img{max-width:100%}
.artnav{background:#1C2126;min-height:40px;display:flex;align-items:center;gap:20px;padding:0 max(16px,env(safe-area-inset-left,0px));font-size:12px;overflow-x:auto;white-space:nowrap;font-family:'Zen Kaku Gothic New','Hiragino Sans',sans-serif;position:relative;z-index:50}
.artnav>*{flex:none}
.artnav .brand{color:#6FA3C0;font-weight:700}
.artnav a{color:#A9B3BA;text-decoration:none;padding:10px 0}
.artnav a:hover,.artnav a:focus-visible{color:#fff}
.artnav a.on{color:#fff;border-bottom:2px solid #6FA3C0}
.artnav .src{margin-left:auto;color:#7E8891;padding-left:16px}
.artnav .src a{color:#A9B3BA;text-decoration:underline}
.art-scroll{overflow-x:auto;max-width:100%}
@media(max-width:700px){.page{padding-left:16px!important;padding-right:16px!important}}
</style>"""

WRAP_JS = """
<script id="artifact-wrap">
{
  for (const el of document.querySelectorAll('table, pre')) {
    if (el.closest('.art-scroll')) continue;
    let p = el.parentElement, scrollable = false;
    while (p && p !== document.body) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll') { scrollable = true; break; } p = p.parentElement; }
    if (scrollable) continue;
    const w = document.createElement('div'); w.className = 'art-scroll';
    el.parentNode.insertBefore(w, el); w.appendChild(el);
  }
}
</script>"""


def link_map(urls):
    m = {}
    for k, src, *_ in DOCS:
        if src:
            m[Path(src).name if src.endswith(".html") else src] = urls.get(k) or fallback_url(k)
    return m


def remove_global_nav(s):
    i = s.find("<!-- Global Nav -->")
    if i < 0:
        return s
    j = s.find("<div", i)
    depth = 0
    for m in re.finditer(r"<div\b|</div>", s[j:]):
        depth += 1 if m.group() == "<div" else -1
        if depth == 0:
            return s[:i] + "<!--ARTNAV-->" + s[j + m.end():]
    return s


def convert_html(key, src, desc, urls):
    s = (ROOT / src).read_text()
    s = remove_global_nav(s)
    lm = link_map(urls)

    def rel(m):
        name, frag = m.group(2), m.group(3) or ""
        if name in lm:
            return f'{m.group(1)}"{html.escape(lm[name])}{frag}"'
        return m.group(0)

    s = re.sub(r'(href=)"([a-z\-]+\.html)(#[^"]*)?"', rel, s)
    s = s.replace("<!--ARTNAV-->", nav(urls, key, src), 1)
    s = re.sub(r"(</title>)", r'\1\n<meta name="claude:search" content="' + html.escape(desc) + '">', s, count=1)
    s = s.replace("</head>", NAV_CSS + "\n</head>", 1)
    s = s.replace("</body>", WRAP_JS + "\n</body>", 1)
    return s


MD_CSS = """
<style>
*{box-sizing:border-box;min-width:0}
body{margin:0;font-family:'Zen Kaku Gothic New','Hiragino Sans',-apple-system,BlinkMacSystemFont,sans-serif;background:#E9EDEF;color:#1C2126;font-size:14px;line-height:1.75}
.page{max-width:1100px;margin:0 auto;padding:32px 24px 72px}
h1{font-size:22px;font-weight:700;margin:0 0 4px}
.meta{font-size:12px;color:#7E8891;margin-bottom:20px;display:flex;flex-wrap:wrap;gap:16px}
.toc{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:22px}
.toc a{font-size:12px;color:#2E6480;background:#fff;border:1px solid #D9E0E3;border-radius:999px;padding:4px 11px;text-decoration:none}
.toc a:hover{border-color:#2E6480}
.intro,.section{background:#fff;border-radius:12px;padding:22px 24px;margin-bottom:20px;border:1px solid #D9E0E3}
.intro{background:transparent;border:0;padding:0 2px}
h2{font-size:15px;font-weight:700;margin:0 0 14px;padding-left:12px;border-left:4px solid #2E6480}
h3{font-size:13.5px;font-weight:700;color:#4A535C;margin:20px 0 8px}
p{margin:0 0 10px}
ul,ol{margin:0 0 10px;padding-left:1.4em}
li{margin:3px 0}
table{width:100%;border-collapse:collapse;font-size:13px;margin:6px 0 12px}
th{background:#F2F5F6;padding:8px 12px;text-align:left;font-weight:600;color:#4A535C;font-size:12px;border-bottom:1px solid #D9E0E3;white-space:nowrap}
td{padding:9px 12px;border-bottom:1px solid #E9EDEF;vertical-align:top}
tr:last-child td{border-bottom:none}
code{font-family:'IBM Plex Mono','SF Mono',ui-monospace,monospace;font-size:.9em;background:#F2F5F6;padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}
pre{background:#1C2126;color:#E9EDEF;border-radius:8px;padding:12px 14px;overflow-x:auto}
pre code{background:none;color:inherit;padding:0}
a{color:#2E6480}
strong{color:#1C2126}
blockquote{margin:0 0 10px;padding:8px 14px;background:#E6EEF1;border-radius:8px;color:#1B3F52}
hr{display:none}
</style>"""


def md_to_html(text):
    import markdown
    return markdown.markdown(text, extensions=["tables", "fenced_code", "sane_lists"])


def fix_md_links(body, src, urls):
    lm = link_map(urls)
    base = (ROOT / src).parent

    def rep(m):
        href = m.group(1)
        if re.match(r"^(https?:|mailto:|#)", href):
            return m.group(0)
        path, _, frag = href.partition("#")
        target = (base / path).resolve()
        try:
            relp = str(target.relative_to(ROOT))
        except ValueError:
            return m.group(0)  # リポジトリの外（kanshi など）はそのまま
        if relp in lm:
            return f'href="{html.escape(lm[relp])}"'
        return f'href="{html.escape(BLOB + relp)}{("#" + frag) if frag else ""}"'

    return re.sub(r'href="([^"]+)"', rep, body)


def sectionize(body):
    """h1 を取り出し、h2 ごとに白いカードで包み、目次を作る。"""
    h1 = ""
    m = re.search(r"<h1>(.*?)</h1>", body, re.S)
    if m:
        h1 = re.sub(r"<[^>]+>", "", m.group(1))
        body = body[:m.start()] + body[m.end():]
    parts = re.split(r"(?=<h2>)", body)
    intro, secs, toc = parts[0].strip(), [], []
    for i, p in enumerate(parts[1:], 1):
        t = re.sub(r"<[^>]+>", "", re.search(r"<h2>(.*?)</h2>", p, re.S).group(1))
        p = p.replace("<h2>", f'<h2 id="s{i}">', 1)
        secs.append(f'<section class="section">{p}</section>')
        toc.append(f'<a href="#s{i}">{html.escape(t)}</a>')
    return h1, intro, secs, toc


def convert_md(key, src, desc, urls):
    text = (ROOT / src).read_text()
    for extra in EXTRA_MD.get(key, []):
        t = (ROOT / extra).read_text()
        t = re.sub(r"^# ", "## ", t, count=1, flags=re.M)  # 付録として見出し 2 に下げる
        text += f"\n\n{t}\n\n<!-- from {extra} -->\n"
    body = fix_md_links(md_to_html(text), src, urls)
    h1, intro, secs, toc = sectionize(body)
    title = TITLES.get(key, h1)
    return f"""<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>{html.escape(title)}</title>
<meta name="claude:search" content="{html.escape(desc)}">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Zen+Kaku+Gothic+New:wght@400;500;700&family=IBM+Plex+Mono:wght@500&display=swap">
{MD_CSS}
{NAV_CSS}
</head><body>
{nav(urls, key, src)}
<div class="page">
<h1>{html.escape(h1 or title)}</h1>
<div class="meta"><span>元の文書: {html.escape(src)}</span><span>正本は md。このページは見やすく変換したもの</span></div>
<nav class="toc" aria-label="見出しへ">{"".join(toc)}</nav>
{f'<div class="intro">{intro}</div>' if intro else ''}
{"".join(secs)}
</div>
{WRAP_JS}
</body></html>
"""


def main():
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    urls = load_urls()
    for key, src, label, kind, desc in DOCS:
        if kind == "html":
            s = convert_html(key, src, desc, urls)
        elif kind == "md":
            s = convert_md(key, src, desc, urls)
        else:
            continue
        (out / f"{key}.html").write_text(s)
        print(f"{key}.html  {len(s):>7} bytes  <- {src}")


if __name__ == "__main__":
    main()
