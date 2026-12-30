-- 本番に適用する前に、次の SELECT が 0 行であることを確かめる（重複があると下の DO ブロックで止まる。ADR-0003「データの形と移し方」）
-- SELECT broadcast_id, applicant_id, count(*) FROM "LineMessage" WHERE broadcast_id IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1;

-- CreateEnum
CREATE TYPE "job_recipient_status" AS ENUM ('pending', 'sending', 'sent', 'failed', 'unknown', 'skipped');

-- AlterEnum
ALTER TYPE "background_job_type" ADD VALUE 'line_broadcast';

-- DropIndex
DROP INDEX "linemsg_broadcast_idx";

-- AlterTable
ALTER TABLE "BackgroundJob" ADD COLUMN     "paused_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "LineBroadcast" ADD COLUMN     "job_id" UUID;

-- CreateTable
CREATE TABLE "JobRecipient" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "job_id" UUID NOT NULL,
    "applicant_id" UUID NOT NULL,
    "status" "job_recipient_status" NOT NULL DEFAULT 'pending',
    "batch_size" INTEGER,
    "retry_key" UUID,
    "sent_to" VARCHAR(50),
    "content" TEXT,
    "first_attempted_at" TIMESTAMP(3),
    "error_code" VARCHAR(50),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JobRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "job_recipient_status_idx" ON "JobRecipient"("job_id", "status", "id");

-- CreateIndex
CREATE INDEX "job_recipient_applicant_idx" ON "JobRecipient"("applicant_id");

-- CreateIndex
CREATE UNIQUE INDEX "job_recipient_job_applicant_key" ON "JobRecipient"("job_id", "applicant_id");

-- 一意索引の前に、1 回の一斉送信で同じ相手の履歴が 2 行ないことを確かめる（あれば止めて、手で確かめる。ADR-0003 の移し方）
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "LineMessage" WHERE broadcast_id IS NOT NULL
    GROUP BY broadcast_id, applicant_id HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'LineMessage に (broadcast_id, applicant_id) の重複があります';
  END IF;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "linemsg_broadcast_applicant_key" ON "LineMessage"("broadcast_id", "applicant_id");

-- CreateIndex
CREATE UNIQUE INDEX "LineBroadcast_job_id_key" ON "LineBroadcast"("job_id");

-- AddForeignKey
ALTER TABLE "LineBroadcast" ADD CONSTRAINT "LineBroadcast_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "BackgroundJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobRecipient" ADD CONSTRAINT "JobRecipient_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "BackgroundJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobRecipient" ADD CONSTRAINT "JobRecipient_applicant_id_fkey" FOREIGN KEY ("applicant_id") REFERENCES "Applicant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
