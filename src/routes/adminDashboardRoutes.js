import { Router } from "express";
import { getAdminDashboardStats } from "../controllers/adminDashboardController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

const adminOnly = [authenticate, authorizeRoles(USER_ROLES.ADMIN)];

// Read-only admin dashboard analytics. No mutation routes are registered here.
router.get("/stats", ...adminOnly, getAdminDashboardStats);

export default router;
