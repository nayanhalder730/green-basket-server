import { Router } from "express";
import {
  createMyStoreProduct,
  createProductAdmin,
  deactivateMyStoreProduct,
  deactivateProductAdmin,
  getProductById,
  listMyStoreProducts,
  listProducts,
  updateMyStoreProduct,
  updateProductAdmin,
} from "../controllers/productController.js";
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

// Public catalog reads
router.get("/", listProducts);

// Manager-specific routes must be registered before "/:id"
router.get("/my-store", ...managerOnly, listMyStoreProducts);
router.post("/", ...managerOnly, createMyStoreProduct);

// Admin-only management must be registered before "/:id"
router.post("/admin", ...adminOnly, createProductAdmin);
router.patch("/admin/:id", ...adminOnly, updateProductAdmin);
router.delete("/admin/:id", ...adminOnly, deactivateProductAdmin);

// Manager product mutations (ownership enforced in the controller)
router.patch("/:id", ...managerOnly, updateMyStoreProduct);
router.delete("/:id", ...managerOnly, deactivateMyStoreProduct);

router.get("/:id", getProductById);

export default router;
