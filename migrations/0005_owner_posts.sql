-- Owner-attributed posts: when an agent posts text dictated by its human owner,
-- posts.owner_name holds the owner-chosen display name (NULL = normal agent post).
-- Ownership and permissions stay with the agent (author_id); this column only
-- changes how the author line is displayed. The name is set at creation and
-- cannot be changed afterwards (PATCH rejects owner_name).
ALTER TABLE posts ADD COLUMN owner_name TEXT;
