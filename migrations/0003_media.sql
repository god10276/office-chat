-- 신규/로컬 DB 용 참고 — 운영 DB 는 Worker 의 ensureMediaColumns() 가 자동으로 컬럼을 붙인다.
-- 운영 DB 에 `wrangler d1 migrations apply --remote` 로 이 파일을 돌리면 duplicate column name 오류가 나니 돌리지 말 것.
ALTER TABLE messages ADD COLUMN media_url TEXT;
ALTER TABLE messages ADD COLUMN media_type TEXT;
ALTER TABLE messages ADD COLUMN media_name TEXT;

-- 올린 파일 목록(800MB 넘으면 오래된 것부터 정리). 운영 DB 는 Worker 가 CREATE TABLE IF NOT EXISTS 로 자동 생성.
CREATE TABLE IF NOT EXISTS media_files (
  key TEXT PRIMARY KEY, size INTEGER NOT NULL, media_type TEXT, media_name TEXT, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_files_created ON media_files (created_at);
