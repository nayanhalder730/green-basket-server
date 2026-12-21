import mongoose from "mongoose";
import Store from "../models/Store.js";
import User from "../models/User.js";
import ApiError from "../utils/ApiError.js";
import { USER_ROLES } from "../utils/constants.js";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

// Fields an administrator may set when creating a store. `isActive` is left at
// its schema default on creation and can be changed through PATCH.
const ADMIN_CREATE_FIELDS = [
  "name",
  "slug",
  "description",
  "logo",
  "banner",
  "address",
  "phone",
  "email",
];

// Fields an administrator may update. `managerId` is handled separately so
// ownership stays synchronized with the User collection.
const ADMIN_UPDATE_FIELDS = [
  "name",
  "slug",
  "description",
  "logo",
  "banner",
  "address",
  "phone",
  "email",
  "isActive",
];

// Store managers may only edit their own store's public profile fields.
const MANAGER_UPDATABLE_FIELDS = [
  "name",
  "description",
  "logo",
  "banner",
  "address",
  "phone",
  "email",
];

// Explicitly rejected on the manager endpoint instead of being silently
// ignored, so an attempt to escalate privileges is always visible.
const MANAGER_FORBIDDEN_FIELDS = [
  "managerId",
  "isActive",
  "slug",
  "role",
  "assignedStoreId",
  "_id",
  "id",
  "createdAt",
  "updatedAt",
];

function getBody(req) {
  const body = req.body;
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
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

function pickFields(body, allowedFields) {
  const picked = {};
  for (const field of allowedFields) {
    if (Object.hasOwn(body, field)) {
      picked[field] = body[field];
    }
  }
  return picked;
}

/**
 * Map Mongoose errors to safe API errors so internal driver/model details are
 * never exposed to the client.
 */
function mapStoreError(error) {
  if (error instanceof ApiError) {
    return error;
  }

  if (error?.name === "ValidationError") {
    const firstError = Object.values(error.errors || {})[0];
    return new ApiError(
      400,
      firstError?.message || "Please provide valid store details."
    );
  }

  if (error?.name === "CastError") {
    return new ApiError(400, "Invalid store identifier or field value.");
  }

  if (error?.code === 11000) {
    const duplicateField = Object.keys(error.keyPattern || error.keyValue || {})[0];

    if (duplicateField === "slug") {
      return new ApiError(409, "A store with this slug already exists.");
    }

    if (duplicateField === "managerId") {
      return new ApiError(
        409,
        "This store manager is already assigned to another store."
      );
    }

    return new ApiError(409, "A store with these unique details already exists.");
  }

  const wrapped = new ApiError(500, "Unable to complete the store request.");
  wrapped.cause = error;
  return wrapped;
}

/**
 * Verify that a user can be assigned as a store manager.
 *
 * - The account must exist, be active, and have the store_manager role.
 * - A manager can only belong to one store. When `allowAssignedToStore` is
 *   true, an assignment to `storeId` itself is accepted (used when validating
 *   the current manager before reactivating a store).
 */
async function validateAssignableManager(
  managerId,
  { storeId = null, allowAssignedToStore = false } = {}
) {
  const manager = await User.findById(managerId);

  if (!manager) {
    throw new ApiError(400, "Assigned store manager account does not exist.");
  }

  if (manager.role !== USER_ROLES.STORE_MANAGER) {
    throw new ApiError(400, "Assigned user must have the store_manager role.");
  }

  if (!manager.isActive) {
    throw new ApiError(400, "Assigned store manager account is inactive.");
  }

  const assignedStoreId = manager.assignedStoreId
    ? String(manager.assignedStoreId)
    : null;

  if (
    assignedStoreId &&
    !(
      allowAssignedToStore &&
      storeId &&
      assignedStoreId === String(storeId)
    )
  ) {
    throw new ApiError(
      409,
      "This store manager is already assigned to another store."
    );
  }

  return manager;
}

function resolveManagerStoreId(req) {
  const rawStoreId = req.storeId ?? req.user?.assignedStoreId;
  if (!rawStoreId) {
    throw new ApiError(403, "Forbidden: store manager has no assigned store.");
  }
  return requireObjectId(String(rawStoreId), "store id");
}

function assertStoreOwnedBy(store, userId) {
  if (!store.managerId || String(store.managerId) !== String(userId)) {
    throw new ApiError(
      403,
      "Forbidden: you can only access your assigned store."
    );
  }
}

function hasStoreAssignment(user, storeId) {
  return Boolean(user?.assignedStoreId) &&
    String(user.assignedStoreId) === String(storeId);
}

function assignmentRollbackError(errors) {
  const error = new ApiError(
    500,
    "Store manager reassignment failed and its rollback could not be verified. Please contact support."
  );
  error.cause = errors;
  return error;
}

async function releaseManagerAssignment(managerId, storeId) {
  const result = await User.updateOne(
    {
      _id: managerId,
      role: USER_ROLES.STORE_MANAGER,
      assignedStoreId: storeId,
    },
    { $set: { assignedStoreId: null } }
  );

  if (result?.modifiedCount === 1) {
    return;
  }

  const manager = await User.findById(managerId);
  if (!manager || !manager.assignedStoreId) {
    return;
  }

  throw new Error("The new manager assignment could not be released safely.");
}

async function restoreManagerAssignment(managerId, storeId) {
  const manager = await User.findById(managerId);
  if (!manager || manager.role !== USER_ROLES.STORE_MANAGER) {
    throw new Error("The previous store manager could not be restored.");
  }

  if (hasStoreAssignment(manager, storeId)) {
    return;
  }

  if (manager.assignedStoreId) {
    throw new Error(
      "The previous manager is now assigned to another store; assignment was not overwritten."
    );
  }

  const result = await User.updateOne(
    {
      _id: managerId,
      role: USER_ROLES.STORE_MANAGER,
      assignedStoreId: null,
    },
    { $set: { assignedStoreId: storeId } }
  );

  if (result?.modifiedCount === 1) {
    return;
  }

  const latestManager = await User.findById(managerId);
  if (!hasStoreAssignment(latestManager, storeId)) {
    throw new Error("The previous store manager could not be restored safely.");
  }
}

async function isManagerAssignmentConsistent(
  storeId,
  previousManagerId,
  nextManagerId
) {
  const [nextManager, previousManager] = await Promise.all([
    User.findById(nextManagerId),
    previousManagerId ? User.findById(previousManagerId) : null,
  ]);

  return (
    nextManager?.role === USER_ROLES.STORE_MANAGER &&
    hasStoreAssignment(nextManager, storeId) &&
    (!previousManager || !hasStoreAssignment(previousManager, storeId))
  );
}

async function recoverFailedStoreReassignment({
  storeId,
  previousManagerId,
  nextManagerId,
}) {
  let currentStore;
  try {
    currentStore = await Store.findById(storeId);
  } catch (error) {
    throw assignmentRollbackError([error]);
  }

  if (
    currentStore &&
    String(currentStore.managerId) === String(nextManagerId)
  ) {
    if (
      await isManagerAssignmentConsistent(
        storeId,
        previousManagerId,
        nextManagerId
      )
    ) {
      return currentStore;
    }

    throw assignmentRollbackError([
      new Error("The persisted Store and Manager assignments do not match."),
    ]);
  }

  const rollbackErrors = [];

  if (
    currentStore &&
    previousManagerId &&
    String(currentStore.managerId) === String(previousManagerId)
  ) {
    try {
      await restoreManagerAssignment(previousManagerId, storeId);
    } catch (error) {
      rollbackErrors.push(error);
    }
  }

  try {
    await releaseManagerAssignment(nextManagerId, storeId);
  } catch (error) {
    rollbackErrors.push(error);
  }

  if (rollbackErrors.length > 0) {
    throw assignmentRollbackError(rollbackErrors);
  }

  return null;
}

/**
 * GET /api/stores
 * Public listing of active stores.
 */
export async function listStores(req, res, next) {
  try {
    const stores = await Store.find({ isActive: true }).sort({
      createdAt: -1,
    });

    return res.status(200).json({
      success: true,
      data: {
        stores: stores.map((store) => store.toPublicJSON()),
      },
    });
  } catch (error) {
    return next(mapStoreError(error));
  }
}

/**
 * GET /api/stores/:id
 * Public store details. Inactive stores are hidden from public callers.
 */
export async function getStoreById(req, res, next) {
  try {
    const storeId = requireObjectId(req.params?.id, "store id");
    const store = await Store.findById(storeId);

    if (!store || !store.isActive) {
      throw new ApiError(404, "Store not found.");
    }

    return res.status(200).json({
      success: true,
      data: {
        store: store.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapStoreError(error));
  }
}

/**
 * GET /api/stores/my-store
 * Return the store assigned to the authenticated store manager.
 */
export async function getMyStore(req, res, next) {
  try {
    const storeId = resolveManagerStoreId(req);
    const store = await Store.findById(storeId);

    if (!store) {
      throw new ApiError(404, "Store not found.");
    }

    assertStoreOwnedBy(store, req.user?.id);

    return res.status(200).json({
      success: true,
      data: {
        store: store.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapStoreError(error));
  }
}

/**
 * POST /api/stores
 * Admin-only store creation. The assigned manager's User.assignedStoreId is
 * updated in the same request; if that claim fails, the new store is removed.
 */
export async function createStore(req, res, next) {
  let created = false;
  let store = null;

  try {
    const body = getBody(req);
    const managerId = requireObjectId(body.managerId, "managerId");
    const storeData = pickFields(body, ADMIN_CREATE_FIELDS);

    store = new Store({
      ...storeData,
      managerId,
    });

    await store.validate();
    await validateAssignableManager(managerId);

    const managerAlreadyHasStore = await Store.findOne({ managerId });
    if (managerAlreadyHasStore) {
      throw new ApiError(
        409,
        "This store manager is already assigned to another store."
      );
    }

    await store.save();
    created = true;

    const claimResult = await User.updateOne(
      {
        _id: managerId,
        role: USER_ROLES.STORE_MANAGER,
        isActive: true,
        assignedStoreId: null,
      },
      { $set: { assignedStoreId: store._id } }
    );

    if (!claimResult || claimResult.modifiedCount !== 1) {
      throw new ApiError(
        409,
        "This store manager is already assigned to another store."
      );
    }

    return res.status(201).json({
      success: true,
      message: "Store created successfully.",
      data: {
        store: store.toPublicJSON(),
      },
    });
  } catch (error) {
    if (created && store?._id) {
      try {
        await Store.deleteOne({ _id: store._id });
      } catch {
        // Best-effort rollback; the original error is reported below.
      }
    }

    return next(mapStoreError(error));
  }
}

/**
 * PATCH /api/stores/my-store
 * Store managers can update only profile fields of their own store.
 * Ownership, activation, and slug fields are rejected with 403.
 */
export async function updateMyStore(req, res, next) {
  try {
    const body = getBody(req);

    const forbiddenFields = MANAGER_FORBIDDEN_FIELDS.filter((field) =>
      Object.hasOwn(body, field)
    );
    if (forbiddenFields.length > 0) {
      throw new ApiError(
        403,
        `Forbidden: store managers cannot modify ${forbiddenFields.join(", ")}.`
      );
    }

    const updates = pickFields(body, MANAGER_UPDATABLE_FIELDS);
    if (Object.keys(updates).length === 0) {
      throw new ApiError(400, "No valid fields provided for update.");
    }

    const storeId = resolveManagerStoreId(req);
    const store = await Store.findById(storeId);

    if (!store) {
      throw new ApiError(404, "Store not found.");
    }

    assertStoreOwnedBy(store, req.user?.id);

    Object.assign(store, updates);
    await store.validate();
    await store.save();

    return res.status(200).json({
      success: true,
      message: "Store updated successfully.",
      data: {
        store: store.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapStoreError(error));
  }
}

/**
 * PATCH /api/stores/:id
 * Admin-only store update, including safe manager reassignment and activation.
 */
export async function updateStore(req, res, next) {
  try {
    const storeId = requireObjectId(req.params?.id, "store id");
    const body = getBody(req);

    const updates = pickFields(body, ADMIN_UPDATE_FIELDS);
    const hasManagerField = Object.hasOwn(body, "managerId");
    const hasValidFields = hasManagerField || Object.keys(updates).length > 0;

    if (!hasValidFields) {
      throw new ApiError(400, "No valid fields provided for update.");
    }

    if (
      Object.hasOwn(updates, "isActive") &&
      typeof updates.isActive !== "boolean"
    ) {
      throw new ApiError(400, "isActive must be a boolean value.");
    }

    const store = await Store.findById(storeId);
    if (!store) {
      throw new ApiError(404, "Store not found.");
    }

    const previousManagerId = store.managerId ? String(store.managerId) : null;
    let nextManagerId = previousManagerId;
    let managerChanged = false;

    if (hasManagerField) {
      nextManagerId = requireObjectId(body.managerId, "managerId");
      managerChanged = nextManagerId !== previousManagerId;

      if (managerChanged) {
        // A newly assigned manager must not already belong to another store.
        await validateAssignableManager(nextManagerId);
      }
    }

    if (managerChanged && previousManagerId) {
      const previousManager = await User.findById(previousManagerId);
      if (
        !previousManager ||
        previousManager.role !== USER_ROLES.STORE_MANAGER ||
        !hasStoreAssignment(previousManager, store._id)
      ) {
        throw new ApiError(
          409,
          "The current store manager assignment has changed. Please refresh and try again."
        );
      }
    }

    // A store may only be active while it has a valid, active manager.
    if (updates.isActive === true) {
      if (!nextManagerId) {
        throw new ApiError(
          400,
          "An active store must have an assigned store manager."
        );
      }

      if (!managerChanged) {
        await validateAssignableManager(nextManagerId, {
          storeId: store._id,
          allowAssignedToStore: true,
        });
      }
    }

    Object.assign(store, updates);
    if (managerChanged) {
      store.managerId = nextManagerId;
    }

    await store.validate();

    if (managerChanged) {
      const claimResult = await User.updateOne(
        {
          _id: nextManagerId,
          role: USER_ROLES.STORE_MANAGER,
          isActive: true,
          assignedStoreId: null,
        },
        { $set: { assignedStoreId: store._id } }
      );

      if (!claimResult || claimResult.modifiedCount !== 1) {
        throw new ApiError(
          409,
          "This store manager is already assigned to another store."
        );
      }

      if (previousManagerId) {
        let releasePreviousResult;
        try {
          releasePreviousResult = await User.updateOne(
            {
              _id: previousManagerId,
              role: USER_ROLES.STORE_MANAGER,
              assignedStoreId: store._id,
            },
            { $set: { assignedStoreId: null } }
          );
        } catch (error) {
          const rollbackErrors = [];
          try {
            await releaseManagerAssignment(nextManagerId, store._id);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }

          if (!(error instanceof ApiError)) {
            try {
              const currentPreviousManager =
                await User.findById(previousManagerId);
              if (!hasStoreAssignment(currentPreviousManager, store._id)) {
                rollbackErrors.push(
                  new Error(
                    "The previous manager assignment could not be confirmed after a database error."
                  )
                );
              }
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError);
            }
          }

          if (rollbackErrors.length > 0) {
            throw assignmentRollbackError(rollbackErrors);
          }
          throw error;
        }

        if (releasePreviousResult?.modifiedCount !== 1) {
          try {
            await releaseManagerAssignment(nextManagerId, store._id);
          } catch (error) {
            throw assignmentRollbackError([error]);
          }
          throw new ApiError(
            409,
            "The current store manager assignment changed. Please refresh and try again."
          );
        }
      }

      const storeUpdate = { managerId: store.managerId };
      for (const field of Object.keys(updates)) {
        storeUpdate[field] = store.get(field);
      }

      let updatedStore;
      try {
        updatedStore = await Store.findOneAndUpdate(
          { _id: storeId, managerId: previousManagerId },
          { $set: storeUpdate },
          { new: true, runValidators: true }
        );
      } catch (error) {
        updatedStore = await recoverFailedStoreReassignment({
          storeId,
          previousManagerId,
          nextManagerId,
        });
        if (!updatedStore) {
          throw error;
        }
      }

      if (!updatedStore) {
        updatedStore = await recoverFailedStoreReassignment({
          storeId,
          previousManagerId,
          nextManagerId,
        });
        if (!updatedStore) {
          throw new ApiError(
            409,
            "The Store assignment changed before it could be updated. Please refresh and try again."
          );
        }
      }

      return res.status(200).json({
        success: true,
        message: "Store updated successfully.",
        data: {
          store: updatedStore.toPublicJSON(),
        },
      });
    }

    await store.save();

    return res.status(200).json({
      success: true,
      message: "Store updated successfully.",
      data: {
        store: store.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapStoreError(error));
  }
}

/**
 * DELETE /api/stores/:id
 * Admin-only soft deactivation. The document and manager assignment remain so
 * existing references are never broken.
 */
export async function deactivateStore(req, res, next) {
  try {
    const storeId = requireObjectId(req.params?.id, "store id");
    const store = await Store.findById(storeId);

    if (!store) {
      throw new ApiError(404, "Store not found.");
    }

    const wasActive = Boolean(store.isActive);

    if (wasActive) {
      store.isActive = false;
      await store.save();
    }

    return res.status(200).json({
      success: true,
      message: wasActive
        ? "Store deactivated successfully."
        : "Store is already inactive.",
      data: {
        store: store.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapStoreError(error));
  }
}
