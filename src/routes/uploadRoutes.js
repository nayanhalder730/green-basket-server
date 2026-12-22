import { Router } from "express";
import { uploadImage } from "../controllers/uploadController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

const uploadAuth = [
  authenticate,
  authorizeRoles(USER_ROLES.STORE_MANAGER, USER_ROLES.ADMIN),
];

router.post("/image", ...uploadAuth, uploadImage);

export default router;
