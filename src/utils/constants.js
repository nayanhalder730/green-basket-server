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
