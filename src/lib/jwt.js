import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import {
  ACCESS_TOKEN_COOKIE,
  OAUTH_STATE_COOKIE,
  REFRESH_TOKEN_COOKIE,
} from "../utils/constants.js";

const DEFAULT_ACCESS_EXPIRES_IN = "15m";
const DEFAULT_REFRESH_EXPIRES_IN = "7d";

function getRequiredSecret(envName, placeholderValue) {
  const secret = process.env[envName];
  if (!secret || secret === placeholderValue) {
    throw new Error(`${envName} environment variable is not configured.`);
  }
  return secret;
}

/**
 * Parse a JWT duration string (e.g. "15m", "7d", "1h", "30s") into milliseconds.
 */
export function parseDurationToMs(duration, fallbackMs) {
  if (typeof duration === "number" && Number.isFinite(duration)) {
    return duration * 1000;
  }

  if (typeof duration !== "string") {
    return fallbackMs;
  }

  const trimmed = duration.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }

  const match = trimmed.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
  if (!match) {
    return fallbackMs;
  }

  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();

  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };

  return Math.round(amount * multipliers[unit]);
}

/**
 * Sign a short-lived JWT access token for an authenticated user.
 */
export function signAccessToken(user) {
  const secret = getRequiredSecret(
    "JWT_ACCESS_SECRET",
    "your_jwt_access_secret_here"
  );
  const expiresIn =
    process.env.JWT_ACCESS_EXPIRES_IN || DEFAULT_ACCESS_EXPIRES_IN;
  const userId = String(user?._id || user?.id || "");

  if (!userId) {
    throw new Error("Cannot sign access token without a user ID.");
  }

  return jwt.sign(
    {
      sub: userId,
      role: user.role,
      type: "access",
    },
    secret,
    { expiresIn }
  );
}

/**
 * Verify a JWT access token and return its decoded payload.
 */
export function verifyAccessToken(token) {
  const secret = getRequiredSecret(
    "JWT_ACCESS_SECRET",
    "your_jwt_access_secret_here"
  );

  const decoded = jwt.verify(token, secret);
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    decoded.type !== "access" ||
    !decoded.sub
  ) {
    throw new Error("Invalid access token payload.");
  }

  return decoded;
}

/**
 * Sign a longer-lived JWT refresh token with a unique token ID (jti).
 */
export function signRefreshToken(user, tokenId = crypto.randomUUID()) {
  const secret = getRequiredSecret(
    "JWT_REFRESH_SECRET",
    "your_jwt_refresh_secret_here"
  );
  const expiresIn =
    process.env.JWT_REFRESH_EXPIRES_IN || DEFAULT_REFRESH_EXPIRES_IN;
  const userId = String(user?._id || user?.id || "");

  if (!userId) {
    throw new Error("Cannot sign refresh token without a user ID.");
  }

  return jwt.sign(
    {
      sub: userId,
      jti: tokenId,
      type: "refresh",
    },
    secret,
    { expiresIn }
  );
}

/**
 * Verify a JWT refresh token and return its decoded payload.
 */
export function verifyRefreshToken(token) {
  const secret = getRequiredSecret(
    "JWT_REFRESH_SECRET",
    "your_jwt_refresh_secret_here"
  );

  const decoded = jwt.verify(token, secret);
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    decoded.type !== "refresh" ||
    !decoded.sub ||
    !decoded.jti
  ) {
    throw new Error("Invalid refresh token payload.");
  }

  return decoded;
}

/**
 * Hash a refresh token using SHA-256 before storing or matching in MongoDB.
 */
export function hashRefreshToken(token) {
  if (typeof token !== "string" || !token) {
    throw new Error("Refresh token must be a non-empty string.");
  }

  return crypto.createHash("sha256").update(token).digest("hex");
}

function isProductionRuntime() {
  return process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
}

function buildCookieOptions({ path = "/", maxAge } = {}) {
  const isProduction = isProductionRuntime();

  const options = {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? "none" : "lax",
    path,
  };

  if (typeof maxAge === "number") {
    options.maxAge = maxAge;
  }

  return options;
}

/**
 * Attach HTTP-only access and refresh token cookies to the Express response.
 */
export function setAuthCookies(res, { accessToken, refreshToken }) {
  const accessMaxAge = parseDurationToMs(
    process.env.JWT_ACCESS_EXPIRES_IN || DEFAULT_ACCESS_EXPIRES_IN,
    15 * 60 * 1000
  );
  const refreshMaxAge = parseDurationToMs(
    process.env.JWT_REFRESH_EXPIRES_IN || DEFAULT_REFRESH_EXPIRES_IN,
    7 * 24 * 60 * 60 * 1000
  );

  if (accessToken) {
    res.cookie(
      ACCESS_TOKEN_COOKIE,
      accessToken,
      buildCookieOptions({ path: "/", maxAge: accessMaxAge })
    );
  }

  if (refreshToken) {
    res.cookie(
      REFRESH_TOKEN_COOKIE,
      refreshToken,
      buildCookieOptions({ path: "/api/auth", maxAge: refreshMaxAge })
    );
  }
}

/**
 * Clear authentication cookies using matching path and security flags.
 */
export function clearAuthCookies(res) {
  res.clearCookie(ACCESS_TOKEN_COOKIE, buildCookieOptions({ path: "/" }));
  res.clearCookie(
    REFRESH_TOKEN_COOKIE,
    buildCookieOptions({ path: "/api/auth" })
  );
}

function buildOAuthStateCookieOptions(maxAge) {
  const isProduction = isProductionRuntime();

  const options = {
    httpOnly: true,
    secure: isProduction,
    // Lax allows top-level GET OAuth callback redirects from Google while preventing CSRF.
    sameSite: "lax",
    path: "/api/auth/google",
  };

  if (typeof maxAge === "number") {
    options.maxAge = maxAge;
  }

  return options;
}

/**
 * Store short-lived CSRF state token for Google OAuth authorization flow.
 */
export function setOAuthStateCookie(res, state) {
  res.cookie(
    OAUTH_STATE_COOKIE,
    state,
    buildOAuthStateCookieOptions(10 * 60 * 1000)
  );
}

/**
 * Clear the Google OAuth CSRF state cookie using matching options.
 */
export function clearOAuthStateCookie(res) {
  res.clearCookie(OAUTH_STATE_COOKIE, buildOAuthStateCookieOptions());
}
