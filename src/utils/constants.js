export const USER_ROLES = Object.freeze({
  ADMIN: "admin",
  STORE_MANAGER: "store_manager",
  CUSTOMER: "customer",
});

export const ALL_USER_ROLES = Object.freeze(Object.values(USER_ROLES));

// Public registration is customer-only. Store managers and admins are created
// exclusively by an authenticated admin process (future Admin Dashboard).
export const PUBLIC_REGISTER_ROLES = Object.freeze([USER_ROLES.CUSTOMER]);

export const AUTH_PROVIDERS = Object.freeze({
  LOCAL: "local",
  GOOGLE: "google",
  BOTH: "both",
});

export const ACCESS_TOKEN_COOKIE = "gb_access_token";
export const REFRESH_TOKEN_COOKIE = "gb_refresh_token";
export const OAUTH_STATE_COOKIE = "gb_oauth_state";
export const BCRYPT_SALT_ROUNDS = 12;
export const MIN_PASSWORD_LENGTH = 6;
export const MAX_ACTIVE_REFRESH_TOKENS = 5;
export const PASSWORD_RESET_TOKEN_TTL_MS = 30 * 60 * 1000;

// How long each rotated refresh token is remembered so that a delayed or
// in-flight duplicate request (two tabs, a retry, a prefetch) is recognised as
// a benign race instead of a replay attack. This window never re-issues tokens
// and only ever covers a small, bounded list of recent rotations, so it cannot
// be used to mint unlimited sessions.
export const REFRESH_TOKEN_REUSE_GRACE_MS = 10 * 1000;

// Upper bound on the number of rotation grace records kept per user. Bounds
// document growth while still covering several devices rotating concurrently.
export const MAX_RECENT_REFRESH_ROTATIONS = 5;

// Image upload constraints.
export const MAX_UPLOAD_FILE_SIZE = 2 * 1024 * 1024; // 2 MB
export const ALLOWED_UPLOAD_MIME_TYPES = Object.freeze([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
