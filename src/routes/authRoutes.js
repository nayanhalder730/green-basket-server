import { Router } from "express";
import { createHash } from "node:crypto";
import {
  forgotPassword,
  getMe,
  googleAuthCallback,
  googleAuthStart,
  login,
  logout,
  refresh,
  register,
  resetPassword,
  updateMyProfile,
} from "../controllers/authController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { createRateLimiter } from "../middleware/rateLimitMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

function hashRateLimitValue(value) {
  return createHash("sha256")
    .update(String(value || ""))
    .digest("hex");
}

const registerLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: "Too many registration attempts. Please try again later.",
});

const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: "Too many login attempts. Please try again later.",
});

const refreshLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: "Too many session refresh attempts. Please try again later.",
});

const googleAuthLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: "Too many Google authentication attempts. Please try again later.",
});

const forgotPasswordIpLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: "Too many password reset requests. Please try again later.",
});

const forgotPasswordEmailLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 3,
  message: "Too many password reset requests for this email. Please try again later.",
  keyGenerator: (req) =>
    `forgot-email:${hashRateLimitValue(
      String(req.body?.email || "").trim().toLowerCase()
    )}`,
});

const resetPasswordIpLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: "Too many password reset attempts. Please try again later.",
});

const resetPasswordTokenLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: "Too many password reset attempts for this link. Please try again later.",
  keyGenerator: (req) =>
    `reset-token:${hashRateLimitValue(String(req.body?.token || "").trim())}`,
});

router.post("/register", registerLimiter, register);
router.post("/login", loginLimiter, login);
router.post("/refresh", refreshLimiter, refresh);
router.post("/logout", logout);
router.get("/me", authenticate, getMe);
router.patch(
  "/me",
  authenticate,
  authorizeRoles(USER_ROLES.CUSTOMER, USER_ROLES.STORE_MANAGER, USER_ROLES.ADMIN),
  updateMyProfile
);
router.get("/google", googleAuthLimiter, googleAuthStart);
router.get("/google/callback", googleAuthLimiter, googleAuthCallback);
router.post(
  "/forgot-password",
  forgotPasswordIpLimiter,
  forgotPasswordEmailLimiter,
  forgotPassword
);
router.post(
  "/reset-password",
  resetPasswordIpLimiter,
  resetPasswordTokenLimiter,
  resetPassword
);

export default router;
