"use client";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

/**
 * 共通のエラー画面（ADR-0004 の 6 節の保険）。DB が止まっただけのときも、素のエラーを出さない。
 * エラーの詳細（メッセージ・構成）は画面に出さない。応募者の画面（/line）でも出るので、文字は 16px にする。
 */
export default function ErrorPage() {
  return (
    <main className="flex min-h-screen w-full items-center justify-center bg-background p-6">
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
    </main>
  );
}
