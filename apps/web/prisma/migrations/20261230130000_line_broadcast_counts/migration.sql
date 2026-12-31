-- 一斉送信の件数を 32,767 より大きくできるようにする（4 万件以上の規模）
ALTER TABLE "LineBroadcast" ALTER COLUMN "recipient_count" SET DATA TYPE INTEGER;
ALTER TABLE "LineBroadcast" ALTER COLUMN "sent_count" SET DATA TYPE INTEGER;

-- 送信履歴で、一斉送信ごとの送信先を数える
CREATE INDEX "linemsg_broadcast_idx" ON "LineMessage"("broadcast_id");
