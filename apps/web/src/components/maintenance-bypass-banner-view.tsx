import { BypassTitlePrefix } from "./maintenance-bypass-title";

/**
 * 確認用の目印の見た目（画面の仕様 10 節）。サーバーの目印と、エラー画面の中の目印の両方で使う。
 * 予告の帯と見間違えないよう、濃い地に白い文字。閉じられない。記号は読み上げない（文で伝える）。
 */
export function BypassBannerView() {
  return (
    <div
      role="region"
      aria-label="確認用の表示"
      className="sticky top-0 z-50 w-full bg-[var(--panel-dark)] px-4 py-2 text-sm text-white"
    >
      <BypassTitlePrefix />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {/* 狭い幅では本文に最低限の幅を取り、ボタンを下の行に送る */}
        <p className="min-w-0 flex-1 basis-64">
          <span aria-hidden="true" className="mr-1">
            ◆
          </span>
          <strong>メンテナンス中（確認用の表示）</strong>
          　あなたは確かめのために通っています。保存や送信は実際に反映されます。実際の応募者には送信しないでください。
        </p>
        {/* JavaScript がなくても使えるフォーム。押すとメンテナンスの画面に戻る（確認のダイアログは出さない） */}
        <form method="post" action="/maintenance/bypass">
          <input type="hidden" name="action" value="stop" />
          <button
            type="submit"
            className="min-h-11 rounded-md border border-white/70 px-3 py-1 font-bold text-white underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          >
            確認用の表示をやめる
          </button>
        </form>
      </div>
    </div>
  );
}
