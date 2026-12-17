import User from "../models/User.js";
import { verifyAccessToken } from "../lib/jwt.js";
import { ACCESS_TOKEN_COOKIE } from "../utils/constants.js";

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
      return res.status(401).json({
        success: false,
        message: "Unauthorized: access token required.",
      });
    }

    let decoded;
    try {
      decoded = verifyAccessToken(token);
    } catch {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: invalid or expired access token.",
      });
    }

    const user = await User.findById(decoded.sub);
    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: user account no longer exists.",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: account is deactivated.",
      });
    }

    req.user = user.toPublicJSON();
    return next();
  } catch (error) {
    return next(error);
  }
}

export const requireAuth = authenticate;
