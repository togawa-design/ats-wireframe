import { headers } from "next/headers";
import { BYPASS_HEADER } from "@/lib/maintenance/bypass";
import { MaintenanceStatusBanner } from "./maintenance-status-banner";

/**
 * スタッフの画面の上部の帯（画面の仕様 6・7.2・8・10 節）。サーバーでは確認用の通しの有無だけを渡し、
 * 予告・止まっている・再開の帯は、開いた画面が状態の入口に聞いて出す。
 * 通した印は proxy が付けるヘッダー（外から来た同じ名前のヘッダーは proxy が消している）。
 */
export async function MaintenanceBanner({ showNotice = true }: { showNotice?: boolean }) {
  const h = await headers();
  return <MaintenanceStatusBanner initialBypass={h.has(BYPASS_HEADER)} showNotice={showNotice} />;
}
