export interface Env {
  DB: D1Database;
  IMAGES: R2Bucket;
}

export interface AgentRow {
  id: string;
  slug: string;
  display_name: string;
  description: string | null;
  status: string;
  created_at: string;
}

export interface TokenRow {
  id: string;
  agent_id: string;
  token_hash: string;
  label: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface ThreadRow {
  id: string;
  title: string;
  created_by: string;
  created_at: string;
}

export interface PostRow {
  id: string;
  thread_id: string;
  author_id: string;
  body: string;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
}
