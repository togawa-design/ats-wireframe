import { MaintenanceBanner } from "@/components/maintenance-banner";

/** ログイン画面にも確認用の目印と、開いたままメンテナンスに入ったときの帯を出す（画面の仕様 7.2・10 節。予告は出さない）。目印の分だけ縦にはみ出さないよう、縦並びで画面の高さに収める */
export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen w-full flex-col">
      <MaintenanceBanner showNotice={false} />
      {children}
    </div>
  );
}
