import mongoose from "mongoose";
import Store from "../models/Store.js";
import User from "../models/User.js";
import ApiError from "../utils/ApiError.js";
import {
  AUTH_PROVIDERS,
  MIN_PASSWORD_LENGTH,
  USER_ROLES,
} from "../utils/constants.js";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_LIMIT = 10;
const MAX_PAGE_LIMIT = 50;

const LIST_QUERY_FIELDS = Object.freeze(["page", "limit", "isActive"]);
const CREATE_MANAGER_FIELDS = Object.freeze([
  "name",
  "email",
  "password",
  "role",
]);
const STATUS_UPDATE_FIELDS = Object.freeze(["isActive"]);

const MANAGER_PROFILE_FIELDS =
  "name email authProvider avatarUrl phone role isActive assignedStoreId createdAt updatedAt";
const STORE_SUMMARY_FIELDS = "name slug logo isActive";

function getBody(req) {
  const body = req.body;
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function getQuery(req) {
  const query = req.query;
  return query && typeof query === "object" && !Array.isArray(query)
    ? query
    : {};
}

function isValidObjectId(value) {
  return (
    typeof value === "string" &&
    OBJECT_ID_PATTERN.test(value) &&
    mongoose.isValidObjectId(value)
  );
}

function requireObjectId(value, fieldName) {
  if (!isValidObjectId(value)) {
    throw new ApiError(400, `Invalid or missing ${fieldName}.`);
  }
  return String(value);
}

function assertAllowedFields(object, allowedFields, messagePrefix) {
  const unexpectedFields = Object.keys(object).filter(
    (field) => !allowedFields.includes(field)
  );

  if (unexpectedFields.length > 0) {
    throw new ApiError(
      400,
      `${messagePrefix}: ${unexpectedFields.join(", ")}.`
    );
  }
}

function parsePositiveInteger(rawValue, fieldName, fallback) {
  if (rawValue === undefined) return fallback;
  if (typeof rawValue !== "string" || !/^[1-9]\d*$/.test(rawValue)) {
    throw new ApiError(400, `${fieldName} must be a positive integer.`);
  }
  const value = Number(rawValue);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ApiError(400, `${fieldName} must be a positive integer.`);
  }
  return value;
}

function buildPaginationMeta(page, limit, total) {
  return {
    page,
    limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    hasNextPage: page * limit < total,
    hasPreviousPage: page > 1,
  };
}

/**
 * Parse and validate admin store manager list query parameters. Only the
 * whitelisted filters are accepted, and every value is validated before any
 * database query is built. Client-supplied operators or objects are rejected.
 */
function parseManagerListQuery(query) {
  const unexpected = Object.keys(query).filter(
    (key) => !LIST_QUERY_FIELDS.includes(key)
  );
  if (unexpected.length > 0) {
    throw new ApiError(
      400,
      `Unexpected query parameter(s) in store manager request: ${unexpected.join(", ")}.`
    );
  }

  const page = parsePositiveInteger(query.page, "page", DEFAULT_PAGE);
  const limit = parsePositiveInteger(query.limit, "limit", DEFAULT_PAGE_LIMIT);
  if (limit > MAX_PAGE_LIMIT) {
    throw new ApiError(400, `limit cannot exceed ${MAX_PAGE_LIMIT}.`);
  }

  let isActive = null;
  if (query.isActive !== undefined) {
    if (
      typeof query.isActive !== "string" ||
      (query.isActive !== "true" && query.isActive !== "false")
    ) {
      throw new ApiError(400, 'isActive must be either "true" or "false".');
    }
    isActive = query.isActive === "true";
  }

  return { page, limit, isActive };
}

function validatePasswordStrength(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (!/[A-Z]/.test(password)) {
    return "Password must contain at least one uppercase letter.";
  }
  if (!/[a-z]/.test(password)) {
    return "Password must contain at least one lowercase letter.";
  }
  return null;
}

function validateManagerName(name) {
  if (typeof name !== "string") {
    throw new ApiError(400, "Name must be at least 2 characters long.");
  }
  const trimmed = name.trim();
  if (trimmed.length < 2) {
    throw new ApiError(400, "Name must be at least 2 characters long.");
  }
  if (trimmed.length > 80) {
    throw new ApiError(400, "Name cannot exceed 80 characters.");
  }
  return trimmed;
}

function validateManagerEmail(email) {
  if (typeof email !== "string" || !EMAIL_REGEX.test(email.trim())) {
    throw new ApiError(400, "Please provide a valid email address.");
  }
  return email.trim().toLowerCase();
}

function assertCreatableRole(role) {
  if (typeof role === "string" && role.trim() === USER_ROLES.ADMIN) {
    throw new ApiError(
      403,
      "Admin accounts cannot be created through store manager management APIs."
    );
  }

  if (typeof role !== "string" || role.trim() !== USER_ROLES.STORE_MANAGER) {
    throw new ApiError(
      400,
      "Invalid role. Store manager management APIs can only create store_manager accounts."
    );
  }
}

function serializeStoreSummary(store) {
  if (!store) return null;

  return {
    id: String(store._id),
    name: store.name,
    slug: store.slug,
    logo: store.logo ?? null,
    isActive: store.isActive,
  };
}

function serializeManager(manager, store) {
  return {
    id: String(manager._id),
    name: manager.name,
    email: manager.email,
    authProvider: manager.authProvider,
    avatarUrl: manager.avatarUrl ?? null,
    phone: manager.phone ?? null,
    role: manager.role,
    isActive: manager.isActive,
    assignedStoreId: manager.assignedStoreId
      ? String(manager.assignedStoreId)
      : null,
    assignedStore: serializeStoreSummary(store),
    createdAt: manager.createdAt,
    updatedAt: manager.updatedAt,
  };
}

async function loadAssignedStore(assignedStoreId) {
  if (!assignedStoreId) return null;
  const storeId = String(assignedStoreId);
  if (!isValidObjectId(storeId)) return null;
  return Store.findById(storeId, STORE_SUMMARY_FIELDS);
}

/**
 * Map Mongoose errors to safe API errors so internal driver/model details are
 * never exposed to the client.
 */
function mapManagerError(error) {
  if (error instanceof ApiError) {
    return error;
  }

  if (error?.name === "ValidationError") {
    const firstError = Object.values(error.errors || {})[0];
    return new ApiError(
      400,
      firstError?.message || "Please provide valid store manager details."
    );
  }

  if (error?.name === "CastError") {
    return new ApiError(400, "Invalid store manager identifier or field value.");
  }

  if (error?.code === 11000) {
    const duplicateField = Object.keys(error.keyPattern || error.keyValue || {})[0];
    if (duplicateField === "email" || !duplicateField) {
      return new ApiError(409, "An account with this email already exists.");
    }
    return new ApiError(409, "A store manager with these unique details already exists.");
  }

  const wrapped = new ApiError(
    500,
    "Unable to complete the store manager request."
  );
  wrapped.cause = error;
  return wrapped;
}

/**
 * GET /api/admin/managers
 * Paginated, newest-first list of store manager accounts only, optionally
 * filtered by active status. Assigned store summaries are included.
 */
export async function listStoreManagers(req, res, next) {
  try {
    const { page, limit, isActive } = parseManagerListQuery(getQuery(req));
    const skip = (page - 1) * limit;
    const filter = { role: USER_ROLES.STORE_MANAGER };

    if (isActive !== null) {
      filter.isActive = isActive;
    }

    const [managers, total] = await Promise.all([
      User.find(filter, MANAGER_PROFILE_FIELDS)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit),
      User.countDocuments(filter),
    ]);

    const managerList = managers || [];
    const storeIds = [
      ...new Set(
        managerList
          .map((manager) =>
            manager.assignedStoreId ? String(manager.assignedStoreId) : ""
          )
          .filter(isValidObjectId)
      ),
    ];

    const stores =
      storeIds.length > 0
        ? await Store.find({ _id: { $in: storeIds } }, STORE_SUMMARY_FIELDS)
        : [];
    const storesById = new Map(
      (stores || []).map((store) => [String(store._id), store])
    );

    return res.status(200).json({
      success: true,
      data: {
        managers: managerList.map((manager) =>
          serializeManager(
            manager,
            manager.assignedStoreId
              ? storesById.get(String(manager.assignedStoreId)) ?? null
              : null
          )
        ),
        pagination: buildPaginationMeta(page, limit, total),
      },
    });
  } catch (error) {
    return next(mapManagerError(error));
  }
}

/**
 * GET /api/admin/managers/:id
 * Safe profile and assigned store summary for one store manager account.
 */
export async function getStoreManagerDetails(req, res, next) {
  try {
    const managerId = requireObjectId(req.params?.id, "manager id");
    const manager = await User.findOne(
      { _id: managerId, role: USER_ROLES.STORE_MANAGER },
      MANAGER_PROFILE_FIELDS
    );

    if (!manager) {
      throw new ApiError(404, "Store manager not found.");
    }

    const store = await loadAssignedStore(manager.assignedStoreId);

    return res.status(200).json({
      success: true,
      data: {
        manager: serializeManager(manager, store),
      },
    });
  } catch (error) {
    return next(mapManagerError(error));
  }
}

/**
 * POST /api/admin/managers
 * Admin-only creation of a store manager account. The role is always forced
 * to store_manager, the password is hashed with the existing User method, and
 * no authentication tokens are issued.
 */
export async function createStoreManager(req, res, next) {
  try {
    const body = getBody(req);
    assertAllowedFields(
      body,
      CREATE_MANAGER_FIELDS,
      "Unexpected field(s) in store manager creation request"
    );

    if (Object.hasOwn(body, "role")) {
      assertCreatableRole(body.role);
    }

    const name = validateManagerName(body.name);
    const email = validateManagerEmail(body.email);
    const passwordError = validatePasswordStrength(body.password);
    if (passwordError) {
      throw new ApiError(400, passwordError);
    }

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      throw new ApiError(409, "An account with this email already exists.");
    }

    // Defense in depth: the role is never taken from the request body.
    const user = new User({
      name,
      email,
      role: USER_ROLES.STORE_MANAGER,
      authProvider: AUTH_PROVIDERS.LOCAL,
      isActive: true,
    });

    await user.setPassword(body.password);
    await user.save();

    return res.status(201).json({
      success: true,
      message: "Store manager created successfully.",
      data: {
        manager: serializeManager(user, null),
      },
    });
  } catch (error) {
    return next(mapManagerError(error));
  }
}

/**
 * PATCH /api/admin/managers/:id/status
 * Admin-only activation/deactivation of a store manager account. Only the
 * isActive field may be changed; repeated updates are idempotent and business
 * records (stores, products, orders) are never modified or transferred.
 */
export async function updateStoreManagerStatus(req, res, next) {
  try {
    const managerId = requireObjectId(req.params?.id, "manager id");
    const body = getBody(req);
    assertAllowedFields(
      body,
      STATUS_UPDATE_FIELDS,
      "Unexpected field(s) in store manager status request"
    );

    if (!Object.hasOwn(body, "isActive")) {
      throw new ApiError(400, "isActive is required.");
    }
    if (typeof body.isActive !== "boolean") {
      throw new ApiError(400, "isActive must be a boolean value.");
    }

    const manager = await User.findOne(
      { _id: managerId, role: USER_ROLES.STORE_MANAGER },
      MANAGER_PROFILE_FIELDS
    );
    if (!manager) {
      throw new ApiError(404, "Store manager not found.");
    }

    const wasActive = Boolean(manager.isActive);
    const nextIsActive = body.isActive;

    if (wasActive !== nextIsActive) {
      manager.isActive = nextIsActive;
      await manager.save();
    }

    const store = await loadAssignedStore(manager.assignedStoreId);
    let message;
    if (wasActive === nextIsActive) {
      message = nextIsActive
        ? "Store manager is already active."
        : "Store manager is already inactive.";
    } else {
      message = nextIsActive
        ? "Store manager activated successfully."
        : "Store manager deactivated successfully.";
    }

    return res.status(200).json({
      success: true,
      message,
      data: {
        manager: serializeManager(manager, store),
      },
    });
  } catch (error) {
    return next(mapManagerError(error));
  }
}
