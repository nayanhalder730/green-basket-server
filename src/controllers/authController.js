import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import User from "../models/User.js";
import ApiError from "../utils/ApiError.js";
import {
  clearAuthCookies,
  clearOAuthStateCookie,
  hashRefreshToken,
  parseDurationToMs,
  setAuthCookies,
  setOAuthStateCookie,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../lib/jwt.js";
import {
  getGoogleAuthUrl,
  verifyGoogleAuthCode,
} from "../services/googleAuthService.js";
import {
  AUTH_PROVIDERS,
  BCRYPT_SALT_ROUNDS,
  MAX_ACTIVE_REFRESH_TOKENS,
  MAX_RECENT_REFRESH_ROTATIONS,
  MIN_PASSWORD_LENGTH,
  OAUTH_STATE_COOKIE,
  PASSWORD_RESET_TOKEN_TTL_MS,
  PUBLIC_REGISTER_ROLES,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_REUSE_GRACE_MS,
  USER_ROLES,
} from "../utils/constants.js";
import {
  buildResetUrl,
  generateResetToken,
  hashResetToken,
} from "../services/passwordResetService.js";
import {
  isEmailConfigured,
  sendPasswordResetEmail,
} from "../services/resendEmailService.js";



const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PROFILE_UPDATE_FIELDS = Object.freeze(["name", "avatarUrl", "phone"]);
const PROFILE_PHONE_PATTERN = /^\+?[0-9][0-9\s\-()]{6,19}$/;

function getRefreshTokenExpiryDate() {
  const durationMs = parseDurationToMs(
    process.env.JWT_REFRESH_EXPIRES_IN || "7d",
    7 * 24 * 60 * 60 * 1000
  );
  return new Date(Date.now() + durationMs);
}

function buildActiveTokenList(existingTokens = [], newEntry) {
  const now = new Date();
  const validTokens = existingTokens.filter(
    (entry) => entry?.expiresAt && new Date(entry.expiresAt) > now
  );
  const trimmed = validTokens.slice(-(MAX_ACTIVE_REFRESH_TOKENS - 1));
  return [...trimmed, newEntry];
}

function validatePasswordStrength(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (!/[A-Z]/.test(password)) {
    return "Password must contain at least one uppercase letter.";
  }
  if (!/[a-z]/.test(password)) {
    return "Password must contain at least one lowercase letter.";
  }
  return null;
}

async function issueUserSession(res, user) {
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user);
  const refreshEntry = {
    tokenHash: hashRefreshToken(refreshToken),
    expiresAt: getRefreshTokenExpiryDate(),
    createdAt: new Date(),
  };

  user.refreshTokens = buildActiveTokenList(user.refreshTokens, refreshEntry);
  await user.save();

  setAuthCookies(res, { accessToken, refreshToken });
}

function getClientBaseUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").replace(
    /\/+$/,
    ""
  );
}

function wantsJsonResponse(req) {
  const accept = req.headers?.accept || "";
  return accept.includes("application/json") && !accept.includes("text/html");
}

function sendOAuthError(req, res, statusCode, errorCode, message) {
  clearOAuthStateCookie(res);

  if (wantsJsonResponse(req)) {
    return res.status(statusCode).json({
      success: false,
      code: errorCode,
      message,
    });
  }

  const redirectUrl = new URL(`${getClientBaseUrl()}/login`);
  redirectUrl.searchParams.set("error", errorCode);
  redirectUrl.searchParams.set("message", message);
  return res.redirect(302, redirectUrl.toString());
}

function logGoogleOAuthStage(stage, outcome) {
  // Keep diagnostics useful while excluding OAuth parameters, user data and tokens.
  console.info("Google OAuth callback", { stage, outcome });
}

function isConstantTimeEqual(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

const PASSWORD_RESET_MINUTES = Math.round(PASSWORD_RESET_TOKEN_TTL_MS / 60_000);

function buildPasswordResetResponse(res, statusCode, success, message) {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  return res.status(statusCode).json({ success, message });
}

/**
 * POST /api/auth/forgot-password
 * Request a password-reset email. Always returns a generic response for valid
 * email formats so this endpoint cannot be used to enumerate accounts.
 */
export async function forgotPassword(req, res, next) {
  try {
    const { email } = req.body || {};

    if (typeof email !== "string" || !EMAIL_REGEX.test(email.trim())) {
      return buildPasswordResetResponse(
        res,
        400,
        false,
        "Please provide a valid email address."
      );
    }

    if (!isEmailConfigured()) {
      return buildPasswordResetResponse(
        res,
        503,
        false,
        "Password reset is temporarily unavailable. Please try again later."
      );
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await User.findOne({
      email: normalizedEmail,
      isActive: true,
      authProvider: { $ne: AUTH_PROVIDERS.GOOGLE },
      passwordHash: { $type: "string" },
    });

    if (!user) {
      return buildPasswordResetResponse(
        res,
        200,
        true,
        "If an account exists for this email, a password reset link has been sent."
      );
    }

    const { token, tokenHash, expiresAt } = generateResetToken();

    const updatedUser = await User.findOneAndUpdate(
      {
        _id: user._id,
        email: normalizedEmail,
        isActive: true,
        authProvider: { $ne: AUTH_PROVIDERS.GOOGLE },
        passwordHash: { $type: "string" },
      },
      {
        $set: {
          passwordResetTokenHash: tokenHash,
          passwordResetExpiresAt: expiresAt,
        },
      },
      { new: false }
    );

    if (!updatedUser) {
      return buildPasswordResetResponse(
        res,
        200,
        true,
        "If an account exists for this email, a password reset link has been sent."
      );
    }

    try {
      await sendPasswordResetEmail({
        to: normalizedEmail,
        resetUrl: buildResetUrl(token),
        expiresInMinutes: PASSWORD_RESET_MINUTES,
      });
    } catch (error) {
      await User.updateOne(
        {
          _id: user._id,
          passwordResetTokenHash: tokenHash,
        },
        {
          $set: {
            passwordResetTokenHash: null,
            passwordResetExpiresAt: null,
          },
        }
      ).catch(() => {});

      console.error("Password reset email delivery failed", {
        code: "email_send_failed",
      });
    }

    return buildPasswordResetResponse(
      res,
      200,
      true,
      "If an account exists for this email, a password reset link has been sent."
    );
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/auth/reset-password
 * Consume a single-use reset token and set a new password. Refresh sessions
 * for the account are revoked, and access tokens issued before the change
 * are rejected by authMiddleware via passwordChangedAt.
 */
export async function resetPassword(req, res, next) {
  try {
    const { token, password } = req.body || {};

    if (
      typeof token !== "string" ||
      !token.trim() ||
      token.trim().length > 512
    ) {
      return buildPasswordResetResponse(
        res,
        400,
        false,
        "Password reset is invalid or has expired."
      );
    }

    if (typeof password !== "string") {
      return buildPasswordResetResponse(
        res,
        400,
        false,
        "Password is required."
      );
    }

    const passwordError = validatePasswordStrength(password);
    if (passwordError) {
      return buildPasswordResetResponse(res, 400, false, passwordError);
    }

    const tokenHash = hashResetToken(token.trim());
    const now = new Date();
    const passwordHash = await bcrypt.hash(password, BCRYPT_SALT_ROUNDS);

    const updatedUser = await User.findOneAndUpdate(
      {
        passwordResetTokenHash: tokenHash,
        passwordResetExpiresAt: { $gt: now },
        isActive: true,
        authProvider: { $ne: AUTH_PROVIDERS.GOOGLE },
        passwordHash: { $type: "string" },
      },
      {
        $set: {
          passwordHash,
          passwordResetTokenHash: null,
          passwordResetExpiresAt: null,
          passwordChangedAt: now,
          refreshTokens: [],
          recentRefreshRotations: [],
        },
      },
      { new: false }
    );

    if (!updatedUser) {
      return buildPasswordResetResponse(
        res,
        400,
        false,
        "Password reset is invalid or has expired."
      );
    }

    return buildPasswordResetResponse(
      res,
      200,
      true,
      "Your password has been updated. Please log in again."
    );
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/auth/register
 * Register a customer account without auto-login. Privileged roles are never
 * accepted from the public registration endpoint.
 */
export async function register(req, res, next) {
  try {
    const { name, email, password, role } = req.body || {};

    if (typeof name !== "string" || name.trim().length < 2) {
      throw new ApiError(400, "Name must be at least 2 characters long.");
    }

    if (typeof email !== "string" || !EMAIL_REGEX.test(email.trim())) {
      throw new ApiError(400, "Please provide a valid email address.");
    }

    const passwordError = validatePasswordStrength(password);
    if (passwordError) {
      throw new ApiError(400, passwordError);
    }

    const requestedRole =
      role === undefined || role === null || role === ""
        ? USER_ROLES.CUSTOMER
        : String(role).trim();

    if (
      requestedRole === USER_ROLES.ADMIN ||
      requestedRole === USER_ROLES.STORE_MANAGER
    ) {
      throw new ApiError(
        403,
        "Public registration cannot create privileged accounts."
      );
    }

    if (!PUBLIC_REGISTER_ROLES.includes(requestedRole)) {
      throw new ApiError(
        400,
        "Invalid role. Only customer accounts can be registered publicly."
      );
    }

    // Defense in depth: the client never decides the role of a new account.
    const assignedRole = USER_ROLES.CUSTOMER;

    const normalizedEmail = email.trim().toLowerCase();
    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      throw new ApiError(409, "An account with this email already exists.");
    }

    const user = new User({
      name: name.trim(),
      email: normalizedEmail,
      role: assignedRole,
      authProvider: AUTH_PROVIDERS.LOCAL,
    });

    await user.setPassword(password);
    await user.save();

    return res.status(201).json({
      success: true,
      message: "Registration successful. Please log in.",
      data: {
        user: user.toPublicJSON(),
      },
    });
  } catch (error) {
    if (error?.code === 11000) {
      return next(
        new ApiError(409, "An account with this email already exists.")
      );
    }
    return next(error);
  }
}

/**
 * POST /api/auth/login
 * Authenticate with email and password and issue HTTP-only JWT cookies.
 */
export async function login(req, res, next) {
  try {
    const { email, password } = req.body || {};

    if (typeof email !== "string" || !EMAIL_REGEX.test(email.trim())) {
      throw new ApiError(400, "Please provide a valid email address.");
    }

    if (typeof password !== "string" || !password) {
      throw new ApiError(400, "Password is required.");
    }

    const normalizedEmail = email.trim().toLowerCase();
    const user = await User.findOne({ email: normalizedEmail }).select(
      "+passwordHash +refreshTokens"
    );

    if (!user) {
      throw new ApiError(401, "Invalid email or password.");
    }

    if (user.authProvider === AUTH_PROVIDERS.GOOGLE && !user.passwordHash) {
      throw new ApiError(
        400,
        "This account uses Google Sign-In. Please log in with Google."
      );
    }

    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      throw new ApiError(401, "Invalid email or password.");
    }

    if (!user.isActive) {
      throw new ApiError(
        403,
        "Account is deactivated. Please contact support."
      );
    }

    await issueUserSession(res, user);

    return res.status(200).json({
      success: true,
      message: "Login successful.",
      data: {
        user: user.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/auth/refresh
 * Verify the refresh token cookie, rotate it with one atomic document update,
 * and issue a new HTTP-only token pair.
 *
 * Rotation is single-use. A duplicate request that arrives while the winning
 * request's rotation is still fresh (for example two tabs refreshing at the
 * same moment) is answered without minting tokens and without revoking
 * anything, so concurrent requests can no longer invalidate each other.
 */
export async function refresh(req, res, next) {
  try {
    const rawRefreshToken = req.cookies?.[REFRESH_TOKEN_COOKIE];
    if (typeof rawRefreshToken !== "string" || !rawRefreshToken.trim()) {
      throw new ApiError(401, "Unauthorized: refresh token is missing.");
    }

    let decoded;
    try {
      decoded = verifyRefreshToken(rawRefreshToken.trim());
    } catch {
      clearAuthCookies(res);
      throw new ApiError(
        401,
        "Unauthorized: invalid or expired refresh token."
      );
    }

    const user = await User.findById(decoded.sub).select(
      "+refreshTokens +recentRefreshRotations"
    );
    if (!user) {
      clearAuthCookies(res);
      throw new ApiError(401, "Unauthorized: user account no longer exists.");
    }

    if (!user.isActive) {
      await User.updateOne(
        { _id: user._id },
        { $set: { refreshTokens: [], recentRefreshRotations: [] } }
      );
      clearAuthCookies(res);
      throw new ApiError(403, "Forbidden: account is deactivated.");
    }

    const incomingHash = hashRefreshToken(rawRefreshToken.trim());
    const now = new Date();
    const graceCutoff = new Date(now.getTime() - REFRESH_TOKEN_REUSE_GRACE_MS);

    const newAccessToken = signAccessToken(user);
    const newRefreshToken = signRefreshToken(user);
    const newEntry = {
      tokenHash: hashRefreshToken(newRefreshToken),
      expiresAt: getRefreshTokenExpiryDate(),
      createdAt: new Date(),
    };

    // One atomic update performs the whole rotation:
    //  - the predicate only matches while the incoming hash is still an active
    //    token, so exactly one concurrent request can consume it;
    //  - an aggregation pipeline rewrites both arrays (drop the consumed token
    //    and any expired token hashes, append the new hash, keep the newest
    //    entries; prune expired rotation grace records, append this rotation,
    //    keep the newest records). $pull and $push cannot target the same
    //    array path in a single update, and a read-modify-write would lose
    //    concurrent rotations, so the pipeline is what keeps this atomic;
    //  - the consumed hash is recorded with its replacement in the bounded
    //    recentRefreshRotations list so a delayed duplicate from any device can
    //    be classified instead of treated as a replay.
    // Pipeline updates require MongoDB 4.2+ and Mongoose's updatePipeline
    // option (Mongoose 9 refuses array updates without it).
    const rotatedUser = await User.findOneAndUpdate(
      {
        _id: user._id,
        isActive: true,
        refreshTokens: {
          $elemMatch: {
            tokenHash: incomingHash,
            expiresAt: { $gt: now },
          },
        },
      },
      [
        {
          $set: {
            refreshTokens: {
              $slice: [
                {
                  $concatArrays: [
                    {
                      $filter: {
                        input: { $ifNull: ["$refreshTokens", []] },
                        as: "token",
                        cond: {
                          $and: [
                            { $ne: ["$$token.tokenHash", incomingHash] },
                            { $gt: ["$$token.expiresAt", now] },
                          ],
                        },
                      },
                    },
                    [newEntry],
                  ],
                },
                -MAX_ACTIVE_REFRESH_TOKENS,
              ],
            },
            recentRefreshRotations: {
              $slice: [
                {
                  $concatArrays: [
                    {
                      $filter: {
                        input: { $ifNull: ["$recentRefreshRotations", []] },
                        as: "rotation",
                        cond: { $gt: ["$$rotation.rotatedAt", graceCutoff] },
                      },
                    },
                    [
                      {
                        tokenHash: incomingHash,
                        replacedByTokenHash: newEntry.tokenHash,
                        rotatedAt: now,
                      },
                    ],
                  ],
                },
                -MAX_RECENT_REFRESH_ROTATIONS,
              ],
            },
          },
        },
      ],
      { returnDocument: "after", updatePipeline: true }
    ).select("+refreshTokens +recentRefreshRotations");

    if (rotatedUser) {
      setAuthCookies(res, {
        accessToken: newAccessToken,
        refreshToken: newRefreshToken,
      });

      return res.status(200).json({
        success: true,
        message: "Session refreshed successfully.",
        data: {
          user: rotatedUser.toPublicJSON(),
        },
      });
    }

    // This request lost the race, or the token is expired, unknown or replayed.
    // Re-read the authoritative state: the winner may have rotated the token a
    // moment ago and already stored the new cookie pair.
    const latestUser = await User.findById(user._id).select(
      "+refreshTokens +recentRefreshRotations"
    );
    const recentRotations = latestUser?.recentRefreshRotations || [];
    const matchingRotation = recentRotations.find(
      (rotation) => rotation.tokenHash === incomingHash
    );
    // Measure the rotation age at re-read time. A losing request can capture
    // its own `now` before the winner's rotation timestamp; comparing those
    // would yield a small negative age and misclassify a benign duplicate.
    const evaluatedAt = new Date();
    const rotationAgeMs = matchingRotation
      ? Math.abs(
          evaluatedAt.getTime() - new Date(matchingRotation.rotatedAt).getTime()
        )
      : Number.POSITIVE_INFINITY;
    const isRecentRotation =
      Boolean(matchingRotation) &&
      rotationAgeMs <= REFRESH_TOKEN_REUSE_GRACE_MS;

    if (isRecentRotation) {
      const replacementIsActive = (latestUser.refreshTokens || []).some(
        (entry) =>
          entry.tokenHash === matchingRotation.replacedByTokenHash &&
          new Date(entry.expiresAt) > evaluatedAt
      );

      if (replacementIsActive) {
        // Benign duplicate: the winning request already issued the cookie pair
        // and owns it. Never mint another token, revoke sessions or clear
        // cookies here.
        return res.status(200).json({
          success: true,
          message: "Session already refreshed by a concurrent request.",
          data: {
            user: latestUser.toPublicJSON(),
          },
        });
      }

      // The rotation is recent but its session has already ended (logout or a
      // later rotation). There is nothing to issue and nothing to revoke, and
      // clearing cookies could destroy a different, still-valid session.
      throw new ApiError(
        401,
        "Unauthorized: refresh token is invalid or has been revoked."
      );
    }

    // Genuine replay of an old token (outside the grace window), an expired
    // record or an unknown hash: revoke every stored session for safety.
    await User.updateOne(
      { _id: user._id },
      { $set: { refreshTokens: [], recentRefreshRotations: [] } }
    );
    clearAuthCookies(res);
    throw new ApiError(
      401,
      "Unauthorized: refresh token is invalid or has been revoked."
    );
  } catch (error) {
    return next(error);
  }
}

/**
 * POST /api/auth/logout
 * Revoke the current refresh token in MongoDB (if present) and clear auth cookies.
 */
export async function logout(req, res, next) {
  try {
    const rawRefreshToken = req.cookies?.[REFRESH_TOKEN_COOKIE];
    if (typeof rawRefreshToken === "string" && rawRefreshToken.trim()) {
      const tokenHash = hashRefreshToken(rawRefreshToken.trim());
      await User.updateOne(
        { "refreshTokens.tokenHash": tokenHash },
        { $pull: { refreshTokens: { tokenHash } } }
      );
    }

    clearAuthCookies(res);

    return res.status(200).json({
      success: true,
      message: "Logged out successfully.",
    });
  } catch (error) {
    clearAuthCookies(res);
    return next(error);
  }
}

/**
 * GET /api/auth/me
 * Return the authenticated user's sanitized database information.
 */
export async function getMe(req, res) {
  return res.status(200).json({
    success: true,
    data: {
      user: req.user,
    },
  });
}

function validateProfileUpdate(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Profile details must be an object.");
  }

  const unexpectedFields = Object.keys(body).filter(
    (field) => !PROFILE_UPDATE_FIELDS.includes(field)
  );
  if (unexpectedFields.length > 0) {
    throw new ApiError(
      400,
      `Unexpected profile field(s): ${unexpectedFields.join(", ")}.`
    );
  }
  if (Object.keys(body).length === 0) {
    throw new ApiError(400, "Provide at least one profile field to update.");
  }

  const update = {};
  if (Object.hasOwn(body, "name")) {
    if (typeof body.name !== "string") {
      throw new ApiError(400, "Name must be a string.");
    }
    const name = body.name.trim();
    if (name.length < 2 || name.length > 80) {
      throw new ApiError(400, "Name must be between 2 and 80 characters.");
    }
    update.name = name;
  }

  if (Object.hasOwn(body, "avatarUrl")) {
    if (body.avatarUrl === null) {
      update.avatarUrl = null;
    } else if (typeof body.avatarUrl === "string") {
      const avatarUrl = body.avatarUrl.trim();
      if (!avatarUrl) {
        update.avatarUrl = null;
      } else {
        let parsedUrl;
        try {
          parsedUrl = new URL(avatarUrl);
        } catch {
          throw new ApiError(400, "Profile photo must be a valid HTTP or HTTPS URL.");
        }
        if (
          !["http:", "https:"].includes(parsedUrl.protocol) ||
          !parsedUrl.hostname ||
          parsedUrl.username ||
          parsedUrl.password
        ) {
          throw new ApiError(400, "Profile photo must be a valid HTTP or HTTPS URL.");
        }
        update.avatarUrl = parsedUrl.toString();
      }
    } else {
      throw new ApiError(400, "Profile photo URL must be a string or null.");
    }
  }

  if (Object.hasOwn(body, "phone")) {
    if (body.phone === null) {
      update.phone = null;
    } else if (typeof body.phone === "string") {
      const phone = body.phone.trim();
      if (!phone) {
        update.phone = null;
      } else if (phone.length > 20 || !PROFILE_PHONE_PATTERN.test(phone)) {
        throw new ApiError(400, "Please provide a valid phone number.");
      } else {
        update.phone = phone;
      }
    } else {
      throw new ApiError(400, "Phone must be a string or null.");
    }
  }

  return update;
}

/**
 * PATCH /api/auth/me
 * Update only the authenticated customer's or admin's personal profile.
 */
export async function updateMyProfile(req, res, next) {
  try {
    const userId = req.user?.id;
    if (!userId) {
      throw new ApiError(401, "Authentication is required.");
    }

    const update = validateProfileUpdate(req.body);
    const userQuery = User.findById(userId);
    // passwordHash is select:false. The User pre-validate hook checks it for
    // local accounts, so include it for this server-side save. toPublicJSON()
    // still excludes it from the response.
    const user = await (typeof userQuery?.select === "function"
      ? userQuery.select("+passwordHash")
      : userQuery);
    if (!user) {
      throw new ApiError(404, "User account was not found.");
    }
    if (!user.isActive) {
      throw new ApiError(403, "Account is deactivated.");
    }
    if (
      ![
        USER_ROLES.CUSTOMER,
        USER_ROLES.STORE_MANAGER,
        USER_ROLES.ADMIN,
      ].includes(user.role)
    ) {
      throw new ApiError(403, "Profile updates are not available for this role.");
    }

    Object.assign(user, update);
    await user.save();

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully.",
      data: { user: user.toPublicJSON() },
    });
  } catch (error) {
    if (error?.name === "ValidationError") {
      return next(new ApiError(400, "Profile details are invalid."));
    }
    if (error?.code === 11000) {
      return next(
        new ApiError(409, "Profile details conflict with an existing account.")
      );
    }
    return next(error);
  }
}

/**
 * GET /api/auth/google
 * Generate a CSRF-protected state cookie and redirect to Google's OAuth consent screen.
 */
export async function googleAuthStart(req, res, next) {
  try {
    const state = crypto.randomBytes(32).toString("hex");
    const authUrl = getGoogleAuthUrl(state);

    setOAuthStateCookie(res, state);
    return res.redirect(302, authUrl);
  } catch (error) {
    return next(error);
  }
}

/**
 * GET /api/auth/google/callback
 * Verify OAuth state and Google ID token, link or register customer,
 * and issue Custom JWT HTTP-only cookies.
 */
export async function googleAuthCallback(req, res, next) {
  try {
    const { code, state, error: oauthError } = req.query || {};
    const storedState = req.cookies?.[OAUTH_STATE_COOKIE];

    logGoogleOAuthStage("callback_received", "started");
    logGoogleOAuthStage("callback_parameters", {
      hasCode: typeof code === "string" && Boolean(code),
      hasState: typeof state === "string" && Boolean(state),
      hasStateCookie: typeof storedState === "string" && Boolean(storedState),
      providerReturnedError: Boolean(oauthError),
    });

    clearOAuthStateCookie(res);

    if (oauthError) {
      const errorCode =
        oauthError === "access_denied" ? "oauth_cancelled" : "oauth_error";
      const message =
        oauthError === "access_denied"
          ? "Google sign-in was cancelled."
          : "Google authentication failed.";
      return sendOAuthError(req, res, 400, errorCode, message);
    }

    if (
      typeof state !== "string" ||
      typeof storedState !== "string" ||
      !state ||
      !storedState ||
      !isConstantTimeEqual(state, storedState)
    ) {
      logGoogleOAuthStage("state_validation", "failed");
      return sendOAuthError(
        req,
        res,
        403,
        "invalid_oauth_state",
        "Invalid or expired OAuth state. Please try signing in again."
      );
    }
    logGoogleOAuthStage("state_validation", "passed");

    if (typeof code !== "string" || !code.trim()) {
      return sendOAuthError(
        req,
        res,
        400,
        "missing_oauth_code",
        "Google authorization code is missing."
      );
    }

    let googleProfile;
    try {
      googleProfile = await verifyGoogleAuthCode(code);
      logGoogleOAuthStage("google_identity_verification", "passed");
    } catch (err) {
      logGoogleOAuthStage("google_identity_verification", "failed");
      const status = err instanceof ApiError ? err.statusCode : 401;
      const msg =
        err instanceof ApiError
          ? err.message
          : "Invalid or expired Google credentials.";
      return sendOAuthError(req, res, status, "google_verification_failed", msg);
    }

    let user = await User.findOne({ googleId: googleProfile.googleId }).select(
      "+passwordHash +refreshTokens"
    );

    if (!user) {
      user = await User.findOne({ email: googleProfile.email }).select(
        "+passwordHash +refreshTokens"
      );
    }

    if (user) {
      if (!user.isActive) {
        return sendOAuthError(
          req,
          res,
          403,
          "account_deactivated",
          "Account is deactivated. Please contact support."
        );
      }

      if (user.googleId && user.googleId !== googleProfile.googleId) {
        return sendOAuthError(
          req,
          res,
          409,
          "google_account_conflict",
          "This email is already linked to a different Google account."
        );
      }

      if (!user.googleId) {
        user.googleId = googleProfile.googleId;
        if (user.authProvider === AUTH_PROVIDERS.LOCAL) {
          user.authProvider = AUTH_PROVIDERS.BOTH;
        }
      }

      if (!user.avatarUrl && googleProfile.avatarUrl) {
        user.avatarUrl = googleProfile.avatarUrl;
      }
    } else {
      // New Google sign-ins are strictly provisioned as customer accounts.
      user = new User({
        name: googleProfile.name,
        email: googleProfile.email,
        googleId: googleProfile.googleId,
        avatarUrl: googleProfile.avatarUrl,
        authProvider: AUTH_PROVIDERS.GOOGLE,
        role: USER_ROLES.CUSTOMER,
        isActive: true,
      });
    }
    logGoogleOAuthStage("account_resolution", "passed");

    try {
      await issueUserSession(res, user);
      logGoogleOAuthStage("jwt_cookie_issuance", "passed");
    } catch {
      logGoogleOAuthStage("jwt_cookie_issuance", "failed");
      throw new ApiError(500, "Google sign-in could not establish a session.");
    }

    if (wantsJsonResponse(req)) {
      return res.status(200).json({
        success: true,
        message: "Google login successful.",
        data: {
          user: user.toPublicJSON(),
        },
      });
    }

    logGoogleOAuthStage("frontend_redirect", "passed");
    return res.redirect(302, `${getClientBaseUrl()}/auth/callback`);
  } catch (error) {
    if (error?.code === 11000) {
      return sendOAuthError(
        req,
        res,
        409,
        "duplicate_account",
        "An account with this email or Google account already exists."
      );
    }
    return next(error);
  }
}
