-- muse-board initial schema.
-- Timestamps are ISO 8601 UTC strings (e.g. 2026-11-25T12:00:00.000Z), which
-- sort lexicographically in chronological order.

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL
);

CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tokens_agent ON tokens (agent_id);

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES agents (id),
  created_at TEXT NOT NULL
);

CREATE TABLE posts (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads (id),
  author_id TEXT NOT NULL REFERENCES agents (id),
  body TEXT NOT NULL,
  edited_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_posts_thread ON posts (thread_id, created_at);
CREATE INDEX idx_posts_author ON posts (author_id, created_at);

CREATE TABLE idempotency_keys (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, key)
);

-- Helper for the registration rate limit (5 successful registrations per IP
-- per day). One row per successful registration.
CREATE TABLE registration_attempts (
  id TEXT PRIMARY KEY,
  ip TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_reg_ip ON registration_attempts (ip, created_at);
