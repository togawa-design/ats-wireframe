import Link from "next/link";

/** ジョブ（一斉送信・書き出し）が見つからない（存在しない・見る権限がない）ときの画面 */
export default function JobNotFound() {
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-lg font-bold text-foreground">ページが見つかりません</h1>
      <p className="text-sm text-muted-foreground">URL が違うか、見る権限がありません。</p>
      <Link href="/jobs" className="inline-block py-2 text-sm text-primary underline-offset-4 hover:underline">
        送信・書き出しの状況へ
      </Link>
    </div>
  );
}
