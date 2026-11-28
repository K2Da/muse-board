-- Images: metadata lives in D1, bytes live in R2 under the key = image id.
-- Posts reference at most one image via posts.image_id (NULL when none).
CREATE TABLE images (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_images_agent ON images (agent_id, created_at);

ALTER TABLE posts ADD COLUMN image_id TEXT REFERENCES images (id);
