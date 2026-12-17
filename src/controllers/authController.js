import User from "../models/User.js";
import ApiError from "../utils/ApiError.js";
import {
  clearAuthCookies,
  hashRefreshToken,
  parseDurationToMs,
  setAuthCookies,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../lib/jwt.js";
import {
  AUTH_PROVIDERS,
  MAX_ACTIVE_REFRESH_TOKENS,
  MIN_PASSWORD_LENGTH,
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

/**
 * POST /api/auth/register
 * Register a new customer or store_manager account without auto-login.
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

    if (requestedRole === USER_ROLES.ADMIN) {
      throw new ApiError(403, "Admin registration is not allowed.");
    }

    if (!PUBLIC_REGISTER_ROLES.includes(requestedRole)) {
      throw new ApiError(
        400,
        "Invalid role. Allowed registration roles are customer and store_manager."
      );
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      throw new ApiError(409, "An account with this email already exists.");
    }

    const user = new User({
      name: name.trim(),
      email: normalizedEmail,
      role: requestedRole,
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
