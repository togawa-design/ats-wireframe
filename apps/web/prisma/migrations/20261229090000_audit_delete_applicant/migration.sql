-- 応募者の削除を監査ログに残す（security.html の delete_applicant。2026-12-29 小川さん決定）
-- AlterEnum
ALTER TYPE "audit_action" ADD VALUE 'delete_applicant';
