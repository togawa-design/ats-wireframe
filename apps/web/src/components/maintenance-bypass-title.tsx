"use client";

import { useEffect } from "react";

const PREFIX = "【確認用】";

/** タブの題名の先頭に「【確認用】」を付ける（画面の仕様 10 節）。画面の移動で題名が変わっても付け直す */
export function BypassTitlePrefix() {
  useEffect(() => {
    const apply = () => {
      if (!document.title.startsWith(PREFIX)) document.title = PREFIX + document.title;
    };
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, []);
  return null;
}
