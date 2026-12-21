import { Router } from "express";
import {
  addCartItem,
  clearCart,
  getCart,
  removeCartItem,
  updateCartItem,
} from "../controllers/cartController.js";
import { authenticate } from "../middleware/authMiddleware.js";
import { authorizeRoles } from "../middleware/roleMiddleware.js";
import { USER_ROLES } from "../utils/constants.js";

const router = Router();

// Every cart endpoint requires an authenticated, active customer account.
const customerOnly = [authenticate, authorizeRoles(USER_ROLES.CUSTOMER)];
router.use(...customerOnly);

router.get("/", getCart);
router.delete("/", clearCart);
router.post("/items", addCartItem);
router.patch("/items/:productId", updateCartItem);
router.delete("/items/:productId", removeCartItem);

export default router;
