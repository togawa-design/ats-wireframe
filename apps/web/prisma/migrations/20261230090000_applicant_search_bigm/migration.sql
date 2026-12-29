-- 応募者の部分一致の検索に pg_bigm の索引を使う（ADR-0002）。
-- 拡張を入れるのに特別な権限が要る環境では、その権限を持つユーザーで先に入れておく。入っていれば何もしない。
-- 拡張が無いときに飛ばすことはしない（索引なしのまま通るのを防ぐ）。
CREATE EXTENSION IF NOT EXISTS pg_bigm;

-- 検索専用の列（小文字にそろえた値）。トリガーが入れる
ALTER TABLE "Applicant" ADD COLUMN "search_name" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Applicant" ADD COLUMN "search_email" TEXT NOT NULL DEFAULT '';

-- 氏名・カナは改行でつなぐ（項目をまたいで当たらないように。検索語の改行はアプリで除く）
CREATE FUNCTION applicant_search_columns() RETURNS trigger AS $$
BEGIN
  NEW."search_name" := lower(
    coalesce(NEW."last_name", '') || E'\n' ||
    coalesce(NEW."first_name", '') || E'\n' ||
    coalesce(NEW."last_name_kana", '') || E'\n' ||
    coalesce(NEW."first_name_kana", '')
  );
  NEW."search_email" := lower(coalesce(NEW."email", ''));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER applicant_search_columns
  BEFORE INSERT OR UPDATE ON "Applicant"
  FOR EACH ROW EXECUTE FUNCTION applicant_search_columns();

-- 既存の行に値を入れる（トリガーが作り直す）
UPDATE "Applicant" SET "search_name" = '';

CREATE INDEX "applicant_search_name_bigm_idx" ON "Applicant" USING GIN ("search_name" gin_bigm_ops);
CREATE INDEX "applicant_search_email_bigm_idx" ON "Applicant" USING GIN ("search_email" gin_bigm_ops);
