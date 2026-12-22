import { Router } from "express";
import {
  getAdminStoreDetails,
  listAdminStores,
} from "../controllers/adminCatalogController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();
const adminOnly = [authenticate, authorizeRoles(USER_ROLES.ADMIN)];

router.get("/", ...adminOnly, listAdminStores);
router.get("/:id", ...adminOnly, getAdminStoreDetails);

export default router;
