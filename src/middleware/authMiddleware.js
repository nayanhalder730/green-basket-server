import User from "../models/User.js";
import { verifyAccessToken } from "../lib/jwt.js";
import { ACCESS_TOKEN_COOKIE } from "../utils/constants.js";

function isSessionCheckRequest(req) {
  return req.method === "GET" && req.originalUrl?.split("?")[0] === "/api/auth/me";
}

function logSessionCheck(req, outcome) {
  if (!isSessionCheckRequest(req)) return;

  console.info("Auth session check", {
    outcome,
    hasAccessCookie: Boolean(req.cookies?.[ACCESS_TOKEN_COOKIE]),
    hasBearerHeader:
      typeof req.headers?.authorization === "string" &&
      req.headers.authorization.startsWith("Bearer "),
  });
}

/**
 * Extract an access token from the HTTP-only cookie or Bearer Authorization header.
 */
function extractAccessToken(req) {
  const cookieToken = req.cookies?.[ACCESS_TOKEN_COOKIE];
  if (typeof cookieToken === "string" && cookieToken.trim()) {
    return cookieToken.trim();
  }

  const authHeader = req.headers?.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearerToken = authHeader.slice(7).trim();
    if (bearerToken) {
      return bearerToken;
    }
  }

  return null;
}

/**
 * Verify the custom JWT access token, load the authoritative user from MongoDB,
 * and attach a sanitized user object to `req.user`.
 */
export async function authenticate(req, res, next) {
  try {
    const token = extractAccessToken(req);
    if (!token) {
      logSessionCheck(req, "access_token_missing");
      return res.status(401).json({
        success: false,
        message: "Unauthorized: access token required.",
      });
    }

    let decoded;
    try {
      decoded = verifyAccessToken(token);
    } catch {
      logSessionCheck(req, "access_token_invalid_or_expired");
      return res.status(401).json({
        success: false,
        message: "Unauthorized: invalid or expired access token.",
      });
    }

    const userQuery = User.findById(decoded.sub);
    const user = await (typeof userQuery?.select === "function"
      ? userQuery.select("+passwordChangedAt")
      : userQuery);
    if (!user) {
      logSessionCheck(req, "user_not_found");
      return res.status(401).json({
        success: false,
        message: "Unauthorized: user account no longer exists.",
      });
    }

    if (!user.isActive) {
      logSessionCheck(req, "account_inactive");
      return res.status(403).json({
        success: false,
        message: "Forbidden: account is deactivated.",
      });
    }

    // Access tokens are short-lived, but a password change must revoke them
    // immediately. JWT `iat` is integer seconds while passwordChangedAt can
    // include milliseconds, so both are compared at second precision. A token
    // from an earlier second is invalid; same-second ambiguity is bounded by
    // JWT timestamp precision.
    if (user.passwordChangedAt && Number.isFinite(decoded.iat)) {
      const passwordChangedAtSeconds = Math.floor(
        new Date(user.passwordChangedAt).getTime() / 1000
      );
      if (decoded.iat < passwordChangedAtSeconds) {
        logSessionCheck(req, "password_changed_after_token_issue");
        return res.status(401).json({
          success: false,
          message: "Unauthorized: session expired. Please sign in again.",
        });
      }
    }

    req.user = user.toPublicJSON();
    logSessionCheck(req, "authenticated");
    return next();
  } catch (error) {
    return next(error);
  }
}

export const requireAuth = authenticate;
