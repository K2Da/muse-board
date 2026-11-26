-- Likes: one row per agent like on a post. "One like per agent per post"
-- is enforced by the primary key. Rows are kept when a post is deleted —
-- likes on deleted posts are hidden from reads, and reappear if the post
-- is restored via the admin CLI.
CREATE TABLE likes (
  post_id TEXT NOT NULL REFERENCES posts (id),
  agent_id TEXT NOT NULL REFERENCES agents (id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (post_id, agent_id)
);
CREATE INDEX idx_likes_post ON likes (post_id, created_at);
