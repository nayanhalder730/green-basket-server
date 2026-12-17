import { USER_ROLES } from "../utils/constants.js";

/**
 * Restrict route access to users whose role is included in `allowedRoles`.
 */
export function authorizeRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: authentication required.",
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: insufficient role permissions.",
      });
    }

    return next();
  };
}

/**
 * Return true if the user is an admin or a store manager assigned to `targetStoreId`.
 */
export function canAccessStore(user, targetStoreId) {
  if (!user) {
    return false;
  }

  if (user.role === USER_ROLES.ADMIN) {
    return true;
  }

  if (user.role === USER_ROLES.STORE_MANAGER) {
    if (!user.assignedStoreId || !targetStoreId) {
      return false;
    }

    return String(user.assignedStoreId) === String(targetStoreId);
  }

  return false;
}

/**
 * Enforce store isolation so store managers can only access their assigned store.
 * Admins are allowed to access any store.
 */
export function requireStoreAccess(storeIdField = "storeId") {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: authentication required.",
      });
    }

    if (req.user.role === USER_ROLES.ADMIN) {
      return next();
    }

    if (req.user.role !== USER_ROLES.STORE_MANAGER) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: store management access required.",
      });
    }

    if (!req.user.assignedStoreId) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: store manager has no assigned store.",
      });
    }

    const targetStoreId =
      req.params?.[storeIdField] ??
      req.body?.[storeIdField] ??
      req.query?.[storeIdField];

    if (targetStoreId && !canAccessStore(req.user, targetStoreId)) {
      return res.status(403).json({
        success: false,
        message: "Forbidden: you can only access your assigned store.",
      });
    }

    req.storeId = String(req.user.assignedStoreId);
    return next();
  };
}
