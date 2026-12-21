import { Router } from "express";
import {
  createStoreManager,
  getStoreManagerDetails,
  listStoreManagers,
  updateStoreManagerStatus,
} from "../controllers/adminManagerController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

const adminOnly = [authenticate, authorizeRoles(USER_ROLES.ADMIN)];

// Admin-only store manager account management. Store assignment and
// reassignment remain handled by the existing admin-only Store APIs.
router.get("/", ...adminOnly, listStoreManagers);
router.get("/:id", ...adminOnly, getStoreManagerDetails);
router.post("/", ...adminOnly, createStoreManager);
router.patch("/:id/status", ...adminOnly, updateStoreManagerStatus);

export default router;
