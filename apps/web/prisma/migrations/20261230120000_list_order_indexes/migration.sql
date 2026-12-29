-- 選考の一覧・カンバンを、件数が増えても索引で新しい順に読めるように、選考に作成日時を持たせる。
ALTER TABLE "Selection" ADD COLUMN "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- 既存の行は、応募者の登録日時で埋める（応募の登録と同時に選考を作っているため）
UPDATE "Selection" s SET "created_at" = a."created_at" FROM "Applicant" a WHERE a."id" = s."applicant_id";

CREATE INDEX "selection_created_idx" ON "Selection"("created_at" DESC, "id" DESC);
CREATE INDEX "selection_stage_created_idx" ON "Selection"("current_stage_id", "created_at" DESC, "id" DESC);

-- アンケートの自由記述の回答を、新しい順に 50 件ずつ読む
CREATE INDEX "survey_response_submitted_idx" ON "SurveyResponse"("survey_id", "submitted_at" DESC, "id" DESC);
