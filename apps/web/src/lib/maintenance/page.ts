/**
 * メンテナンス中の画面（ADR-0004 の決定 2、画面の仕様の 4・5・8 節）。
 * proxy の中で組み立てる自己完結の HTML。DB・ログイン・共通の部品・外部のファイル（Web フォント・LIFF SDK）を使わない。
 * 設定の値（サービス名・連絡先）と終了予定は必ずエスケープする。URL の引数は画面に埋め込まない。
 */
import { endInfo, escapeHtml, NO_END_TEXT, OVERDUE_TEXT } from "./format";

export type MaintenancePageKind =
  /** スタッフの画面と /login */
  | "staff"
  /** 画面が移る送信（CSV の書き出しなど）の結果。読み込み直しで二重に送らないよう「前の画面に戻る」 */
  | "staff-not-executed"
  /** /line 以下（LINE のトークの案内あり） */
  | "applicant-line"
  /** QR コードの転送先（友だち追加の前の人がいるので、LINE のトークの案内なし） */
  | "applicant-qr";

export type MaintenancePageInput = {
  kind: MaintenancePageKind;
  endAt?: string;
  serviceName?: string;
  contact?: string;
  now: Date;
};

// 色は globals.css の値（paper・ink・steel・line・text-mid）。ライトの配色だけ
const STYLE = `
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:#E9EDEF;color:#1C2126;font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;line-height:1.7}
main{min-height:100vh;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:1rem 1rem calc(1rem + env(safe-area-inset-bottom,0px))}
.card{width:100%;background:#fff;border:1px solid #D9E0E3;border-radius:0.75rem;padding:1.5rem;overflow-wrap:anywhere}
.staff .card{max-width:24rem;font-size:0.875rem}
.applicant .card{max-width:28rem;font-size:1rem}
.service{margin:0 0 1rem;color:#5B6670;font-size:0.875rem}
h1{margin:0 0 0.75rem;font-size:1.25rem;font-weight:700;line-height:1.4}
p{margin:0 0 0.75rem}
.end{font-weight:700}
.applicant .end-time{display:block;font-size:1.125rem}
.button{display:flex;align-items:center;justify-content:center;width:100%;min-height:2.75rem;margin:1.25rem 0 1rem;padding:0.5rem 1rem;border-radius:0.5rem;background:#2E6480;color:#fff;font-weight:700;text-decoration:none}
.applicant .button{min-height:3rem}
.button:focus-visible{outline:3px solid #1B3F52;outline-offset:2px}
.note{color:#1C2126}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
`;

function endHtml(endAt: string | undefined, now: Date, applicant: boolean): string {
  const info = endInfo(endAt, now);
  if (info.kind === "overdue") return `<p class="end">${escapeHtml(OVERDUE_TEXT)}</p>`;
  const text = info.kind === "scheduled" ? info.text : NO_END_TEXT;
  if (info.kind === "none") return `<p class="end">${escapeHtml(text)}</p>`;
  return applicant
    ? `<p class="end">終了予定<span class="end-time">${escapeHtml(text)}</span></p>`
    : `<p class="end">終了予定　${escapeHtml(text)}</p>`;
}

/**
 * 終了を自動で確かめる小さなスクリプト（8 節）。表示中だけ 30 秒ごと（数秒ずらす）と、画面に戻ったとき。
 * 終わっていたら見出しとボタンの文字を変えるだけで、自動では移らない。確認に失敗したら何も変えない。
 */
const RECHECK_SCRIPT = `
(function(){
  var done=false;
  function check(){
    if(done||document.visibilityState!=="visible")return;
    fetch("/api/maintenance",{cache:"no-store",credentials:"same-origin"}).then(function(r){return r.ok?r.json():null}).then(function(s){
      if(!s||s.maintenance!==false||s.stateKnown===false||done)return;
      done=true;
      document.title="利用を再開しました";
      var h=document.getElementById("m-title");if(h)h.textContent="利用を再開しました";
      var d=document.getElementById("m-detail");if(d)d.hidden=true;
      var b=document.getElementById("m-button");if(b&&b.getAttribute("data-reopen")==="1")b.textContent="画面を開く";
      var l=document.getElementById("m-live");if(l)l.textContent="利用を再開しました";
    }).catch(function(){});
  }
  setInterval(check,30000+Math.floor(Math.random()*5000));
  document.addEventListener("visibilitychange",check);
})();
`;

export function renderMaintenancePage(input: MaintenancePageInput): string {
  const { kind, now } = input;
  const applicant = kind === "applicant-line" || kind === "applicant-qr";
  const serviceName = input.serviceName?.trim() || undefined;
  const contact = input.contact?.trim() || undefined;
  const title = serviceName ? `メンテナンス中 | ${escapeHtml(serviceName)}` : "メンテナンス中";

  const info = endInfo(input.endAt, now);
  const overdue = info.kind === "overdue";
  // 読み込み直し。JavaScript があれば location.reload()（URL の # 以降も残す）、なければ今の URL へのリンク
  const reloadButton = `<a class="button" id="m-button" data-reopen="1" href="" onclick="location.reload();return false;">もう一度読み込む</a>`;

  const parts: string[] = [];
  if (!applicant && serviceName) parts.push(`<p class="service">${escapeHtml(serviceName)}</p>`);
  parts.push(`<h1 id="m-title">メンテナンス中です</h1>`);
  // 終わったと分かったら、この中（利用できない旨と終了予定）を隠す
  const detail: string[] = [];

  if (applicant) {
    detail.push(`<p>しばらくの間、この画面はご利用いただけません。</p>`);
    detail.push(endHtml(input.endAt, now, true));
    // 予定を過ぎたときは同じ案内が続くので省く
    if (!overdue) detail.push(`<p>時間をおいて、もう一度開いてください。</p>`);
    parts.push(`<div id="m-detail">${detail.join("\n")}</div>`);
    parts.push(reloadButton);
    parts.push(`<p class="note">このページは閉じても大丈夫です。</p>`);
    if (kind === "applicant-line") {
      parts.push(
        `<p class="note">LINE のトークにメッセージを送ることもできます。お返事はメンテナンスの終了後になります。</p>`
      );
    }
    if (contact) parts.push(`<p class="note">お急ぎの場合: ${escapeHtml(contact)}</p>`);
  } else {
    detail.push(
      overdue
        ? `<p>作業が終わるまで利用できません。</p>`
        : `<p>作業が終わるまで利用できません。しばらくしてから開き直してください。</p>`
    );
    detail.push(endHtml(input.endAt, now, false));
    parts.push(`<div id="m-detail">${detail.join("\n")}</div>`);
    if (kind === "staff-not-executed") {
      parts.push(`<p>直前の操作は実行されていません。再開後にもう一度お試しください。</p>`);
      // JavaScript が動かなければトップに移る
      parts.push(
        `<a class="button" id="m-button" href="/" onclick="if(history.length>1){history.back();return false;}">前の画面に戻る</a>`
      );
      parts.push(`<noscript><p class="note">ブラウザの「戻る」でも前の画面に戻れます。</p></noscript>`);
    } else {
      parts.push(reloadButton);
    }
    if (contact) parts.push(`<p class="note">お急ぎの場合: ${escapeHtml(contact)}</p>`);
  }
  // 再開の知らせを読み上げる入れ物。最初から空で置き、変わったときだけ文を入れる
  parts.push(`<p class="sr-only" role="status" id="m-live"></p>`);

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body class="${applicant ? "applicant" : "staff"}">
<main><div class="card">
${parts.join("\n")}
</div></main>
<script>${RECHECK_SCRIPT}</script>
</body>
</html>`;
}

export type BypassPageError = "invalid" | "origin" | "too_large";

const BYPASS_ERRORS: Record<BypassPageError, string> = {
  invalid: "確認用の値が正しくないか、期限が切れています。",
  origin: "この画面からは受け付けられませんでした。渡された正しいアドレスで開き直してください。",
  too_large: "送る内容が大きすぎます。値だけを貼り付けてください。",
};

/**
 * 確認用の通しの入口の画面（ADR-0004 の 3 節）。値は URL に付けず、ここに貼り付けて送る。
 * 一般向けのメンテナンスの画面からはリンクしない。
 * リファラーの指定は付けない（no-referrer にすると、フォームの送信の Origin が null になり、入口が受け付けない）。
 */
export function renderBypassPage(input: { error?: BypassPageError }): string {
  const message = input.error ? BYPASS_ERRORS[input.error] : null;
  const error = message ? `<p class="error" id="key-error" role="alert">${escapeHtml(message)}</p>` : "";
  const invalidAttrs = message ? ` aria-invalid="true" aria-describedby="key-error"` : "";
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="robots" content="noindex">
<title>${message ? "入力を確かめてください | " : ""}確認用の表示</title>
<style>${STYLE}
label{display:block;font-weight:700;margin:0 0 0.25rem}
input{width:100%;min-height:2.75rem;padding:0.5rem 0.75rem;border:1px solid #5B6670;border-radius:0.5rem;font:inherit}
input:focus-visible{outline:3px solid #1B3F52;outline-offset:2px}
button.button{border:0;font:inherit;font-weight:700;cursor:pointer}
.error{color:#B42318;font-weight:700}
</style>
</head>
<body class="staff">
<main><div class="card">
<h1>確認用の表示</h1>
<p>メンテナンス中に、確かめのために画面を開く人だけが使います。渡された値を貼り付けてください。</p>
${error}
<form method="post" action="/maintenance/bypass">
<label for="key">確認用の値</label>
<input id="key" name="key" type="password" autocomplete="off" spellcheck="false" required${invalidAttrs}>
<button class="button" type="submit">確認用に開く</button>
</form>
</div></main>
</body>
</html>`;
}
