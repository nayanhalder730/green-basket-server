import { Router } from "express";
import {
  getMe,
  googleAuthCallback,
  googleAuthStart,
  login,
  logout,
  refresh,
  register,
} from "../controllers/authController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { createRateLimiter } from "../middleware/rateLimitMiddleware.js";

const router = Router();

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

router.post("/register", registerLimiter, register);
router.post("/login", loginLimiter, login);
router.post("/refresh", refreshLimiter, refresh);
router.post("/logout", logout);
router.get("/me", authenticate, getMe);
router.get("/google", googleAuthLimiter, googleAuthStart);
router.get("/google/callback", googleAuthLimiter, googleAuthCallback);

export default router;
