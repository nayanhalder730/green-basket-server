import { Router } from "express";
import { postAssistantMessage } from "../controllers/aiAssistantController.js";
import { createRateLimiter } from "../middleware/rateLimitMiddleware.js";

const router = Router();

const assistantLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 8,
  message: "Too many assistant requests. Please try again later.",
});

router.post("/assistant", assistantLimiter, postAssistantMessage);

export default router;
