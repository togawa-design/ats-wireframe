import Link from "next/link";

/** 書き出しのジョブが見つからない（存在しない・他人のもの）ときの画面 */
export default function JobNotFound() {
  return (
    <div className="flex flex-col gap-3">
      <h1 className="text-lg font-bold text-foreground">書き出しが見つかりません</h1>
      <p className="text-sm text-muted-foreground">URL が違うか、あなたが頼んだ書き出しではありません。</p>
      <Link href="/jobs" className="inline-block py-2 text-sm text-primary underline-offset-4 hover:underline">
        書き出しの状況へ
      </Link>
    </div>
  );
}
