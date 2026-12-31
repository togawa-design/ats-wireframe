import { headers } from "next/headers";
import { BYPASS_HEADER } from "@/lib/maintenance/bypass";
import { BypassBannerView } from "./maintenance-bypass-banner-view";

/**
 * 確認用の通しで入っている間の目印（画面の仕様 10 節）。全部のスタッフの画面（/login を含む）の上部に出す。
 * 通した印は proxy が付けるヘッダー（外から来た同じ名前のヘッダーは proxy が消している）。
 */
export async function MaintenanceBypassBanner() {
  const h = await headers();
  if (!h.has(BYPASS_HEADER)) return null;
  return <BypassBannerView />;
}
