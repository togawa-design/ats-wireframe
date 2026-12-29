-- 業務時間の設定（1 行だけ）。業務時間外の応募者の削除を監視で知らせるために使う（2026-12-29 小川さん決定）
-- CreateTable
CREATE TABLE "BusinessHours" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "weekdays" SMALLINT[],
    "start_minute" SMALLINT NOT NULL,
    "end_minute" SMALLINT NOT NULL,
    "updated_by" UUID,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BusinessHours_pkey" PRIMARY KEY ("id")
);

-- 業務時間の変更を監査ログに残す（変更前と変更後の値）
-- AlterEnum
ALTER TYPE "audit_action" ADD VALUE 'business_hours_change';
