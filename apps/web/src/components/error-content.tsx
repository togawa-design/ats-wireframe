"use client";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

/** エラー画面の中身（共通のエラー画面とスタッフの画面のエラーで使う）。エラーの詳細は出さない */
export function ErrorContent() {
  return (
    <Card className="w-full max-w-sm border-border">
      <CardHeader>
        <h1 className="text-xl font-bold text-foreground">画面を表示できませんでした</h1>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-base text-foreground">
        <p>
          一時的に処理できない状態です。しばらくしてから、もう一度読み込んでください。
          直前の保存や送信は、できたかどうか確認できていません。しばらくしてから、結果を確かめてください。
        </p>
        <Button className="min-h-11 w-full" onClick={() => window.location.reload()}>
          もう一度読み込む
        </Button>
      </CardContent>
    </Card>
  );
}
