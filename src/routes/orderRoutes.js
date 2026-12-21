import { Router } from "express";
import {
  cancelMyOrder,
  createOrder,
  getMyOrderDetails,
  getMyOrders,
} from "../controllers/orderController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

// Every order endpoint requires an authenticated, active customer account.
const customerOnly = [authenticate, authorizeRoles(USER_ROLES.CUSTOMER)];
router.use(...customerOnly);

router.post("/", createOrder);
router.get("/my", getMyOrders);
router.get("/my/:id", getMyOrderDetails);
router.post("/my/:id/cancel", cancelMyOrder);

export default router;
