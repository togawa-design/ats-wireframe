-- LINE の受信の重複を除く（ADR-0004 の 4 節「通常時の変更」「データの形と移し方」）
-- 列と一意索引を足すだけ。既存の行は NULL のまま（過去のイベント ID は残っていない）。NULL は一意の対象にならない
ALTER TABLE "LineMessage" ADD COLUMN "webhook_event_id" VARCHAR(64);

CREATE UNIQUE INDEX "linemsg_webhook_event_key" ON "LineMessage"("webhook_event_id");
