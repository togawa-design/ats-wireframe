-- CreateEnum
CREATE TYPE "background_job_type" AS ENUM ('export_applicants', 'export_offers');

-- CreateEnum
CREATE TYPE "background_job_status" AS ENUM ('queued', 'running', 'paused', 'completed', 'failed', 'cancelled');

-- CreateTable
CREATE TABLE "BackgroundJob" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "type" "background_job_type" NOT NULL,
    "status" "background_job_status" NOT NULL DEFAULT 'queued',
    "created_by" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "target_id" UUID,
    "params" JSONB NOT NULL DEFAULT '{}',
    "scope" JSONB NOT NULL DEFAULT '{}',
    "total" INTEGER NOT NULL DEFAULT 0,
    "succeeded" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "unknown" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "prepare_cursor" JSONB,
    "next_seq" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lease_token" UUID,
    "lease_until" TIMESTAMP(3),
    "pause_reason" VARCHAR(50),
    "file_path" VARCHAR(200),
    "expires_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "started_at" TIMESTAMP(3),
    "finished_at" TIMESTAMP(3),

    CONSTRAINT "BackgroundJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "background_job_creator_idx" ON "BackgroundJob"("created_by", "created_at" DESC);

-- CreateIndex
CREATE INDEX "background_job_status_idx" ON "BackgroundJob"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "background_job_idempotency_key" ON "BackgroundJob"("created_by", "idempotency_key");

-- AddForeignKey
ALTER TABLE "BackgroundJob" ADD CONSTRAINT "BackgroundJob_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "Staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- CreateIndex
CREATE INDEX "audit_action_created_idx" ON "AuditLog"("action", "created_at");
