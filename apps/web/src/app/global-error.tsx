"use client";

/**
 * ルートのレイアウトごと描けないときのエラー画面（ADR-0004 の 6 節の保険）。
 * レイアウトの代わりに html と body を持つ。共通の部品と CSS に頼らず、それ 1 枚で表示する。
 * エラーの詳細は画面に出さない。
 */
export default function GlobalError() {
  return (
    <html lang="ja">
      <head>
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <title>画面を表示できませんでした</title>
      </head>
      <body
        style={{
          margin: 0,
          background: "#E9EDEF",
          color: "#1C2126",
          fontFamily: 'system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif',
          lineHeight: 1.7,
        }}
      >
        <main
          style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: "1rem" }}
        >
          <div
            style={{
              width: "100%",
              maxWidth: "24rem",
              background: "#fff",
              border: "1px solid #D9E0E3",
              borderRadius: "0.75rem",
              padding: "1.5rem",
              fontSize: "1rem",
              overflowWrap: "anywhere",
            }}
          >
            <h1 style={{ margin: "0 0 0.75rem", fontSize: "1.25rem", fontWeight: 700 }}>画面を表示できませんでした</h1>
            <p style={{ margin: "0 0 1rem" }}>
              一時的に処理できない状態です。しばらくしてから、もう一度読み込んでください。
              直前の保存や送信は、できたかどうか確認できていません。しばらくしてから、結果を確かめてください。
            </p>
            {/* JavaScript が動かなくても効くように、今の URL へのリンクにする */}
            <a
              href=""
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                minHeight: "2.75rem",
                borderRadius: "0.5rem",
                background: "#2E6480",
                color: "#fff",
                fontWeight: 700,
                textDecoration: "none",
              }}
            >
              もう一度読み込む
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
