import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";

export type SelectionsView = "list" | "kanban";

/** カンバンとリストの切り替え。URL（?view=）で持つので、ページ送りや戻るでも表示が保たれる。 */
export function ViewToggle({ view, canUseKanban }: { view: SelectionsView; canUseKanban: boolean }) {
  const linkClass = (active: boolean) =>
    buttonVariants({ variant: active ? "default" : "outline", size: "sm", className: "h-11 px-4 sm:h-8" });
  return (
    <nav aria-label="表示の切り替え" className="flex gap-1.5">
      {canUseKanban ? (
        <Link href="/selections" className={linkClass(view === "kanban")} aria-current={view === "kanban" ? "page" : undefined}>
          カンバン
        </Link>
      ) : (
        <span className="self-center text-xs text-muted-foreground">カンバンでの操作には編集権限が必要です。</span>
      )}
      <Link
        href="/selections?view=list"
        className={linkClass(view === "list")}
        aria-current={view === "list" ? "page" : undefined}
      >
        リスト
      </Link>
    </nav>
  );
}
