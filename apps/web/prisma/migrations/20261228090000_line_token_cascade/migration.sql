-- 応募者を削除したら、LINE の登録リンク（トークン）も一緒に消す。
-- これまでは ON DELETE RESTRICT で、リンクを一度でも発行した応募者を削除できなかった。
-- DropForeignKey
ALTER TABLE "LineRegistrationToken" DROP CONSTRAINT "LineRegistrationToken_applicant_id_fkey";

-- AddForeignKey
ALTER TABLE "LineRegistrationToken" ADD CONSTRAINT "LineRegistrationToken_applicant_id_fkey" FOREIGN KEY ("applicant_id") REFERENCES "Applicant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
