-- 새 메시지 푸시 알림
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 기기(브라우저)마다 구독 1개. name = 이 기기에서 '보내는 사람'으로 고른 멤버 (자기 메시지는 알림 안 함)
-- mode: all = 모든 새 메시지, mention = @내이름 / @전체 일 때만
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint   TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  mode       TEXT NOT NULL DEFAULT 'all',
  created_at INTEGER NOT NULL,
  last_ok    INTEGER
);
