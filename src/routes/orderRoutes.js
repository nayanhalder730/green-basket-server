import { Router } from "express";
import {
  cancelMyOrder,
  createOrder,
  getMyOrderDetails,
  getMyOrders,
  getStoreOrderDetails,
  getStoreOrders,
  updateStoreOrderStatus,
} from "../controllers/orderController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

const customerOnly = [authenticate, authorizeRoles(USER_ROLES.CUSTOMER)];
const managerOnly = [authenticate, authorizeRoles(USER_ROLES.STORE_MANAGER)];

// Customer order endpoints
router.post("/", ...customerOnly, createOrder);
router.get("/my", ...customerOnly, getMyOrders);
router.get("/my/:id", ...customerOnly, getMyOrderDetails);
router.post("/my/:id/cancel", ...customerOnly, cancelMyOrder);

// Store manager order endpoints (scoped to the manager's assigned store)
router.get("/store", ...managerOnly, getStoreOrders);
router.get("/store/:id", ...managerOnly, getStoreOrderDetails);
router.patch("/store/:id/status", ...managerOnly, updateStoreOrderStatus);

export default router;
