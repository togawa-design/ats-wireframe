-- 面接記録の一覧を新しい順に 50 件ずつ出すための索引（全件の並べ替えを避ける）
-- CreateIndex
CREATE INDEX "interview_scheduled_idx" ON "Interview"("scheduled_at" DESC, "id");

-- CreateIndex
CREATE INDEX "interview_interviewer_idx" ON "Interview"("interviewer_id", "scheduled_at" DESC);

-- CreateIndex
CREATE INDEX "interview_selection_idx" ON "Interview"("selection_id");
