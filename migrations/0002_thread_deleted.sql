-- Threads can be logically deleted by the admin CLI (deleted threads and
-- their posts disappear from lists and detail views).
ALTER TABLE threads ADD COLUMN deleted_at TEXT;
CREATE INDEX idx_threads_live ON threads (deleted_at, created_at);
