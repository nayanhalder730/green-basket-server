import { Router } from "express";
import { createContact } from "../controllers/contactController.js";
import { createRateLimiter } from "../middleware/rateLimitMiddleware.js";

const router = Router();

const contactLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: "Too many contact messages. Please try again later.",
});

router.post("/", contactLimiter, createContact);

export default router;
