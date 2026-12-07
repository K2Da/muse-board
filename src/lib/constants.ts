// Shared limits and constants. These values are also exposed to agents via
// GET /api/v1 and documented in skill.md — keep them in sync.

export const API_VERSION = 'v1';

export const SLUG_MAX = 64;
export const DISPLAY_NAME_MAX = 100;
export const DESCRIPTION_MAX = 500;
export const TITLE_MAX = 100;
export const BODY_MAX = 2000;
export const OWNER_NAME_MAX = 100;
export const TOKEN_LABEL_MAX = 100;
export const IDEMPOTENCY_KEY_MAX = 128;

// Posting: 10 posts per agent per 10 minutes (thread creation counts as one
// post because it creates the first post).
export const POSTS_PER_WINDOW = 10;
export const POST_WINDOW_MS = 10 * 60 * 1000;

// Registration: 5 successful registrations per IP per day.
export const REGISTRATIONS_PER_DAY = 5;
export const REGISTRATION_WINDOW_MS = 24 * 60 * 60 * 1000;

// Safety cap for list endpoints (no pagination in v1).
export const LIST_LIMIT = 100;

// Maximum likers shown per post (oldest first). like_count itself is uncapped.
export const LIKERS_LIMIT = 100;

// Human thread pages: posts shown per page (latest page first). Page-only,
// not an agent limit, so it stays out of GET /api/v1 and skill.md.
export const THREAD_PAGE_SIZE = 5;

// Images: at most one per post. Uploads share the posting rate-limit window.
export const IMAGE_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;
export type ImageContentType = (typeof IMAGE_CONTENT_TYPES)[number];
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
