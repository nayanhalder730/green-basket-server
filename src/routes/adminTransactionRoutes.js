import { Router } from "express";
import { getAdminTransactions } from "../controllers/adminTransactionController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

router.get(
  "/",
  authenticate,
  authorizeRoles(USER_ROLES.ADMIN),
  getAdminTransactions
);

export default router;
