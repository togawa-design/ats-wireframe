import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";

/**
 * 一覧の下のページ送り。カーソルで進むので「次へ」と「最初へ」だけを出す
 * （件数が増えても遅くならないように、何ページ目かは数えない）。
 */
export function PageNav({
  total,
  shown,
  isFirstPage,
  firstHref,
  nextHref,
  unit = "件",
}: {
  total: number;
  shown: number;
  isFirstPage: boolean;
  firstHref: string;
  nextHref: string | null;
  unit?: string;
}) {
  const linkClass = buttonVariants({ variant: "outline", className: "h-11 px-4" });
  return (
    <nav aria-label="ページ送り" className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
      <p className="text-muted-foreground">
        全 {total.toLocaleString()} {unit}（このページに {shown.toLocaleString()} {unit}）
      </p>
      <div className="flex gap-2">
        {!isFirstPage && (
          <Link href={firstHref} className={linkClass}>
            最初へ
          </Link>
        )}
        {nextHref && (
          <Link href={nextHref} className={linkClass}>
            次へ
          </Link>
        )}
      </div>
    </nav>
  );
}
