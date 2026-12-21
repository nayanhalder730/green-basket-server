import { Router } from "express";
import {
  createStore,
  deactivateStore,
  getMyStore,
  getStoreById,
  listStores,
  updateMyStore,
  updateStore,
} from "../controllers/storeController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import {
  authorizeRoles,
  requireStoreAccess,
} from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

const adminOnly = [authenticate, authorizeRoles(USER_ROLES.ADMIN)];
const managerOnly = [
  authenticate,
  authorizeRoles(USER_ROLES.STORE_MANAGER),
  requireStoreAccess(),
];

// Public storefront reads
router.get("/", listStores);

// Manager-specific routes must be registered before "/:id"
router.get("/my-store", ...managerOnly, getMyStore);
router.patch("/my-store", ...managerOnly, updateMyStore);

router.get("/:id", getStoreById);

// Admin-only management
router.post("/", ...adminOnly, createStore);
router.patch("/:id", ...adminOnly, updateStore);
router.delete("/:id", ...adminOnly, deactivateStore);

export default router;
