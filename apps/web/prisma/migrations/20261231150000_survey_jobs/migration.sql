-- CreateEnum
CREATE TYPE "survey_recipient_status" AS ENUM ('sending', 'sent', 'unknown');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "background_job_type" ADD VALUE 'survey_send';
ALTER TYPE "background_job_type" ADD VALUE 'survey_remind';

-- AlterTable
ALTER TABLE "SurveyRecipient" ADD COLUMN     "job_id" UUID,
ADD COLUMN     "reminded_job_id" UUID,
ADD COLUMN     "status" "survey_recipient_status" NOT NULL DEFAULT 'sent';

-- CreateIndex
CREATE INDEX "survey_recipient_job_idx" ON "SurveyRecipient"("job_id");

-- AddForeignKey
ALTER TABLE "SurveyRecipient" ADD CONSTRAINT "SurveyRecipient_job_id_fkey" FOREIGN KEY ("job_id") REFERENCES "BackgroundJob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

