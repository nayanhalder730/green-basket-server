import crypto from "node:crypto";
import { PASSWORD_RESET_TOKEN_TTL_MS } from "../utils/constants.js";

/**
 * Generate a single-use password-reset token.
 *
 * The raw token is returned only to be placed in the email link. MongoDB stores
 * its SHA-256 hash, never the raw value.
 */
export function generateResetToken() {
  const token = crypto.randomBytes(32).toString("base64url");

  return {
    token,
    tokenHash: hashResetToken(token),
    expiresAt: new Date(Date.now() + PASSWORD_RESET_TOKEN_TTL_MS),
  };
}

/**
 * Hash a reset token with SHA-256. The token is high-entropy, so a fast hash is
 * appropriate here (unlike user passwords, which use bcrypt).
 */
export function hashResetToken(token) {
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("Reset token must be a non-empty string.");
  }

  return crypto.createHash("sha256").update(token).digest("hex");
}

/**
 * Build a reset link from the server-configured client URL. The incoming Host
 * header is deliberately never used.
 */
export function buildResetUrl(token) {
  const baseUrl = (process.env.CLIENT_URL || "http://localhost:3000").replace(
    /\/+$/,
    ""
  );

  return `${baseUrl}/reset-password?token=${encodeURIComponent(token)}`;
}