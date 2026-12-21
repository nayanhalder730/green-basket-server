import { Router } from "express";
import {
  getAdminOrderDetails,
  getAdminOrders,
} from "../controllers/orderController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

const adminOnly = [authenticate, authorizeRoles(USER_ROLES.ADMIN)];

// Read-only admin order monitoring across all stores. No mutation routes are
// registered here.
router.get("/", ...adminOnly, getAdminOrders);
router.get("/:id", ...adminOnly, getAdminOrderDetails);

export default router;
