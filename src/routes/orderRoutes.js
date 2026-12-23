import { Router } from "express";
import {
  cancelMyOrder,
  createBuyNowCodOrder,
  createOrder,
  getCheckoutQuote,
  getMyPaidOrderInvoice,
  getMyOrderDetails,
  getMyOrders,
  getStoreOrderDetails,
  getStoreOrders,
  updateStoreOrderStatus,
} from "../controllers/orderController.js";
import { getStoreManagerDashboardStats } from "../controllers/storeManagerDashboardController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

const customerOnly = [authenticate, authorizeRoles(USER_ROLES.CUSTOMER)];
const managerOnly = [authenticate, authorizeRoles(USER_ROLES.STORE_MANAGER)];

// Customer order endpoints
router.post("/", ...customerOnly, createOrder);
router.post("/buy-now", ...customerOnly, createBuyNowCodOrder);
router.post("/quote", ...customerOnly, getCheckoutQuote);
router.get("/my", ...customerOnly, getMyOrders);
router.get("/my/:id", ...customerOnly, getMyOrderDetails);
router.get("/my/:id/invoice", ...customerOnly, getMyPaidOrderInvoice);
router.post("/my/:id/cancel", ...customerOnly, cancelMyOrder);

// Store manager order endpoints (scoped to the manager's assigned store)
router.get("/store", ...managerOnly, getStoreOrders);
router.get("/store/dashboard-stats", ...managerOnly, getStoreManagerDashboardStats);
router.get("/store/:id", ...managerOnly, getStoreOrderDetails);
router.patch("/store/:id/status", ...managerOnly, updateStoreOrderStatus);

export default router;
