import { redirect } from "next/navigation";
import { Card, CardContent } from "@/components/ui/card";
import { requireStaff } from "@/lib/auth";
import { getBusinessHours } from "@/lib/business-hours";
import { isAdmin } from "@/lib/permissions";
import { logPermissionDenied } from "@/lib/security-log";
import { BusinessHoursForm } from "./form";

export default async function BusinessHoursPage() {
  const staff = await requireStaff();
  if (!isAdmin(staff)) {
    await logPermissionDenied({ staffId: staff.id, permission: "admin", targetType: "/masters/business-hours" });
    redirect("/");
  }

  const value = await getBusinessHours();

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-lg font-bold text-foreground">業務時間</h1>
        <p className="text-sm text-muted-foreground">
          業務時間外に応募者の削除やデータの書き出しがあったときに、システムの担当者へ知らせるための設定です（日本時間。祝日は平日と同じに扱います）。変更は監査ログに残ります。管理者のみ変更できます。
        </p>
      </div>
      <Card className="border-border">
        <CardContent>
          <BusinessHoursForm value={value} />
        </CardContent>
      </Card>
    </div>
  );
}
