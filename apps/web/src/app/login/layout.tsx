import { MaintenanceBypassBanner } from "@/components/maintenance-bypass-banner";

/** ログイン画面にも確認用の目印を出す（画面の仕様 10 節）。目印の分だけ縦にはみ出さないよう、縦並びで画面の高さに収める */
export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen w-full flex-col">
      <MaintenanceBypassBanner />
      {children}
    </div>
  );
}
