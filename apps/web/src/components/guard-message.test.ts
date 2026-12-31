import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GuardMessage } from "./guarded-form";

describe("GuardMessage", () => {
  it.each([undefined, "text-xs text-foreground"])("折り返しと幅の指定は className（%s）で消えず、記号は読み上げない", (className) => {
    const html = renderToStaticMarkup(createElement(GuardMessage, { message: "送っていません", className }));
    expect(html).toContain('role="alert"');
    for (const c of ["max-w-sm", "whitespace-normal", "break-words", className ?? "basis-full"]) expect(html).toContain(c);
    expect(html).toContain('<span aria-hidden="true" class="mr-1 text-caution-text">⚠</span>送っていません');
    expect(html).not.toContain("destructive");
  });
});
