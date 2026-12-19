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
  MAX_ACTIVE_REFRESH_TOKENS,
  MIN_PASSWORD_LENGTH,
  OAUTH_STATE_COOKIE,
  PUBLIC_REGISTER_ROLES,
  REFRESH_TOKEN_COOKIE,
  USER_ROLES,
} from "../utils/constants.js";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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

function isConstantTimeEqual(a, b) {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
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
 * Verify refresh token cookie, rotate refresh token atomically, and issue new cookies.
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

    const user = await User.findById(decoded.sub).select("+refreshTokens");
    if (!user) {
      clearAuthCookies(res);
      throw new ApiError(401, "Unauthorized: user account no longer exists.");
    }

    if (!user.isActive) {
      user.refreshTokens = [];
      await user.save();
      clearAuthCookies(res);
      throw new ApiError(403, "Forbidden: account is deactivated.");
    }

    const incomingHash = hashRefreshToken(rawRefreshToken.trim());
    const now = new Date();
    const matchingEntry = (user.refreshTokens || []).find(
      (entry) =>
        entry.tokenHash === incomingHash && new Date(entry.expiresAt) > now
    );

    if (!matchingEntry) {
      // Token reuse/replay or expired record: revoke all stored sessions for safety.
      await User.updateOne(
        { _id: user._id },
        { $set: { refreshTokens: [] } }
      );
      clearAuthCookies(res);
      throw new ApiError(
        401,
        "Unauthorized: refresh token is invalid or has been revoked."
      );
    }

    // Atomically consume the incoming refresh token so concurrent requests cannot double-rotate it.
    const consumedUser = await User.findOneAndUpdate(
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
      {
        $pull: { refreshTokens: { tokenHash: incomingHash } },
      },
      { new: true }
    ).select("+refreshTokens");

    if (!consumedUser) {
      clearAuthCookies(res);
      throw new ApiError(
        409,
        "Session refresh conflict. Please try again or log in."
      );
    }

    const newAccessToken = signAccessToken(consumedUser);
    const newRefreshToken = signRefreshToken(consumedUser);
    const newEntry = {
      tokenHash: hashRefreshToken(newRefreshToken),
      expiresAt: getRefreshTokenExpiryDate(),
      createdAt: new Date(),
    };

    consumedUser.refreshTokens = buildActiveTokenList(
      consumedUser.refreshTokens,
      newEntry
    );
    await consumedUser.save();

    setAuthCookies(res, {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
    });

    return res.status(200).json({
      success: true,
      message: "Session refreshed successfully.",
      data: {
        user: consumedUser.toPublicJSON(),
      },
    });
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
      return sendOAuthError(
        req,
        res,
        403,
        "invalid_oauth_state",
        "Invalid or expired OAuth state. Please try signing in again."
      );
    }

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
    } catch (err) {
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

    await issueUserSession(res, user);

    if (wantsJsonResponse(req)) {
      return res.status(200).json({
        success: true,
        message: "Google login successful.",
        data: {
          user: user.toPublicJSON(),
        },
      });
    }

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
