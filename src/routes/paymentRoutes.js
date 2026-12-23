import { Router } from "express";
import {
  createBuyNowStripeCheckoutSession,
  createStripeCheckoutSession,
} from "../controllers/orderController.js";
import { getPaymentResult } from "../controllers/paymentController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();
const customerOnly = [authenticate, authorizeRoles(USER_ROLES.CUSTOMER)];

router.post("/checkout-session", ...customerOnly, createStripeCheckoutSession);
router.post("/buy-now/checkout-session", ...customerOnly, createBuyNowStripeCheckoutSession);
router.get("/success", ...customerOnly, (req, res, next) =>
  getPaymentResult(req, res, next, "success")
);
router.get("/fail", ...customerOnly, (req, res, next) =>
  getPaymentResult(req, res, next, "fail")
);
router.get("/cancel", ...customerOnly, (req, res, next) =>
  getPaymentResult(req, res, next, "cancel")
);

export default router;
