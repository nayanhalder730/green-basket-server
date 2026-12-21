import mongoose from "mongoose";
import Product from "../models/Product.js";
import Store from "../models/Store.js";
import ApiError from "../utils/ApiError.js";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 60;
const MAX_PAGE = 1_000_000;
const MAX_SEARCH_LENGTH = 100;
const MAX_CATEGORY_LENGTH = 60;

// Query-string sort keys mapped to whitelisted MongoDB sort objects.
const PRODUCT_SORT_OPTIONS = Object.freeze({
  newest: Object.freeze({ createdAt: -1 }),
  featured: Object.freeze({ isFeatured: -1, createdAt: -1 }),
  price_asc: Object.freeze({ price: 1, createdAt: -1 }),
  price_desc: Object.freeze({ price: -1, createdAt: -1 }),
  name_asc: Object.freeze({ name: 1 }),
  name_desc: Object.freeze({ name: -1 }),
});

// Fields a store manager may set on create/update. Ownership, activation, and
// featured status are intentionally excluded and force-set by the server.
const PRODUCT_MUTABLE_FIELDS = [
  "name",
  "slug",
  "description",
  "price",
  "discountPrice",
  "category",
  "brand",
  "images",
  "stock",
  "unit",
];

const ADMIN_CREATE_FIELDS = [...PRODUCT_MUTABLE_FIELDS, "isFeatured"];
const ADMIN_UPDATE_FIELDS = [
  ...PRODUCT_MUTABLE_FIELDS,
  "isFeatured",
  "isActive",
];

// Explicitly rejected on manager endpoints so privilege escalation attempts
// are always visible instead of silently ignored.
const MANAGER_FORBIDDEN_FIELDS = [
  "storeId",
  "isActive",
  "isFeatured",
  "role",
  "assignedStoreId",
  "managerId",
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

function normalizeCategory(value) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Map Mongoose errors to safe API errors so internal driver/model details are
 * never exposed to the client.
 */
function mapProductError(error) {
  if (error instanceof ApiError) {
    return error;
  }

  if (error?.name === "ValidationError") {
    const firstError = Object.values(error.errors || {})[0];

    // Nested cast failures contain raw Mongoose casting text; keep those generic.
    if (
      !firstError ||
      firstError.kind === "CastError" ||
      firstError.name === "CastError"
    ) {
      return new ApiError(400, "Please provide valid product details.");
    }

    return new ApiError(
      400,
      firstError.message || "Please provide valid product details."
    );
  }

  if (error?.name === "CastError") {
    return new ApiError(400, "Invalid product identifier or field value.");
  }

  if (error?.code === 11000) {
    const duplicateField = Object.keys(
      error.keyPattern || error.keyValue || {}
    )[0];

    if (duplicateField === "slug") {
      return new ApiError(409, "A product with this slug already exists.");
    }

    return new ApiError(
      409,
      "A product with these unique details already exists."
    );
  }

  const wrapped = new ApiError(500, "Unable to complete the product request.");
  wrapped.cause = error;
  return wrapped;
}

// ---------------------------------------------------------------------------
// Query parsing and pagination
// ---------------------------------------------------------------------------

function parseIntegerQuery(rawValue, fallback, fieldName, maxValue) {
  if (rawValue === undefined) {
    return fallback;
  }

  if (typeof rawValue !== "string" || !/^\d+$/.test(rawValue.trim())) {
    throw new ApiError(400, `${fieldName} must be a positive integer.`);
  }

  const value = Number(rawValue.trim());
  if (!Number.isSafeInteger(value) || value < 1 || value > maxValue) {
    throw new ApiError(400, `${fieldName} must be between 1 and ${maxValue}.`);
  }

  return value;
}

function parseSearch(rawValue) {
  if (rawValue === undefined) {
    return null;
  }

  if (typeof rawValue !== "string") {
    throw new ApiError(400, "search must be a single string value.");
  }

  const value = rawValue.trim();
  if (!value) {
    return null;
  }

  if (value.length > MAX_SEARCH_LENGTH) {
    throw new ApiError(
      400,
      `search cannot exceed ${MAX_SEARCH_LENGTH} characters.`
    );
  }

  return value;
}

function parseCategoryFilter(rawValue) {
  if (rawValue === undefined) {
    return null;
  }

  if (typeof rawValue !== "string") {
    throw new ApiError(400, "category must be a single string value.");
  }

  const value = normalizeCategory(rawValue);
  if (!value) {
    return null;
  }

  if (value.length > MAX_CATEGORY_LENGTH) {
    throw new ApiError(
      400,
      `category cannot exceed ${MAX_CATEGORY_LENGTH} characters.`
    );
  }

  return value;
}

function parseSort(rawValue) {
  if (rawValue === undefined) {
    return PRODUCT_SORT_OPTIONS.newest;
  }

  if (typeof rawValue !== "string") {
    throw new ApiError(400, "sort must be a single string value.");
  }

  const key = rawValue.trim();
  if (!Object.hasOwn(PRODUCT_SORT_OPTIONS, key)) {
    throw new ApiError(
      400,
      `sort must be one of: ${Object.keys(PRODUCT_SORT_OPTIONS).join(", ")}.`
    );
  }

  return PRODUCT_SORT_OPTIONS[key];
}

function parseOptionalStoreId(rawValue) {
  if (rawValue === undefined) {
    return null;
  }

  if (typeof rawValue !== "string" || !isValidObjectId(rawValue)) {
    throw new ApiError(400, "Invalid storeId.");
  }

  return rawValue;
}

function parseListQuery(query) {
  const safeQuery =
    query && typeof query === "object" && !Array.isArray(query) ? query : {};

  return {
    page: parseIntegerQuery(safeQuery.page, DEFAULT_PAGE, "page", MAX_PAGE),
    limit: parseIntegerQuery(safeQuery.limit, DEFAULT_LIMIT, "limit", MAX_LIMIT),
    search: parseSearch(safeQuery.search),
    category: parseCategoryFilter(safeQuery.category),
    sort: parseSort(safeQuery.sort),
  };
}

function buildPagination(page, limit, total) {
  const totalPages = Math.ceil(total / limit);

  return {
    page,
    limit,
    total,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1 && totalPages > 0,
  };
}

async function findProductsPage({ filter, page, limit, sort }) {
  const skip = (page - 1) * limit;
  const [total, products] = await Promise.all([
    Product.countDocuments(filter),
    Product.find(filter).sort(sort).skip(skip).limit(limit),
  ]);

  return {
    products,
    pagination: buildPagination(page, limit, total),
  };
}

function sendProductList(res, products, pagination) {
  return res.status(200).json({
    success: true,
    data: {
      products: products.map((product) => product.toPublicJSON()),
      pagination,
    },
  });
}

// ---------------------------------------------------------------------------
// Store Manager scoping
// ---------------------------------------------------------------------------

function assertNoManagerForbiddenFields(body) {
  const forbiddenFields = MANAGER_FORBIDDEN_FIELDS.filter((field) =>
    Object.hasOwn(body, field)
  );

  if (forbiddenFields.length > 0) {
    throw new ApiError(
      403,
      `Forbidden: store managers cannot modify ${forbiddenFields.join(", ")}.`
    );
  }
}

/**
 * Resolve the store manager's assigned store from the authenticated user
 * (never from request input) and verify the manager actually owns that store.
 */
async function resolveManagerStore(req) {
  const rawStoreId = req.user?.assignedStoreId ?? req.storeId;
  if (!rawStoreId) {
    throw new ApiError(403, "Forbidden: store manager has no assigned store.");
  }

  const storeId = requireObjectId(String(rawStoreId), "store id");
  const store = await Store.findById(storeId);

  if (!store) {
    throw new ApiError(404, "Assigned store not found.");
  }

  if (
    !req.user?.id ||
    !store.managerId ||
    String(store.managerId) !== String(req.user.id)
  ) {
    throw new ApiError(
      403,
      "Forbidden: you can only manage products for your assigned store."
    );
  }

  return store;
}

function assertProductOwnedByStore(product, storeId) {
  if (!product.storeId || String(product.storeId) !== String(storeId)) {
    throw new ApiError(
      403,
      "Forbidden: you can only manage products for your assigned store."
    );
  }
}

async function respondProductDeactivated(product, res) {
  const wasActive = Boolean(product.isActive);

  if (wasActive) {
    product.isActive = false;
    await product.save();
  }

  return res.status(200).json({
    success: true,
    message: wasActive
      ? "Product deactivated successfully."
      : "Product is already inactive.",
    data: {
      product: product.toPublicJSON(),
    },
  });
}

// ---------------------------------------------------------------------------
// Public reads
// ---------------------------------------------------------------------------

/**
 * Build the public product filter. Products are always restricted to active
 * stores; returns null when no active store can match so the caller can skip
 * querying the products collection.
 */
async function buildPublicProductFilter({ storeId, category, search }) {
  let storeFilter;

  if (storeId) {
    const store = await Store.findById(storeId);
    if (!store || !store.isActive) {
      return null;
    }
    storeFilter = storeId;
  } else {
    const storeIds = await Store.distinct("_id", { isActive: true });
    const activeStoreIds = (storeIds || []).map((id) => String(id));

    if (activeStoreIds.length === 0) {
      return null;
    }
    storeFilter = { $in: activeStoreIds };
  }

  const filter = { isActive: true, storeId: storeFilter };
  if (category) {
    filter.category = category;
  }
  if (search) {
    filter.$text = { $search: search };
  }

  return filter;
}

/**
 * GET /api/products
 * Public catalog listing: active products from active stores only.
 */
export async function listProducts(req, res, next) {
  try {
    const { page, limit, search, category, sort } = parseListQuery(req.query);
    const storeId = parseOptionalStoreId(req.query?.storeId);

    const filter = await buildPublicProductFilter({
      storeId,
      category,
      search,
    });

    if (!filter) {
      return sendProductList(
        res,
        [],
        buildPagination(page, limit, 0)
      );
    }

    const { products, pagination } = await findProductsPage({
      filter,
      page,
      limit,
      sort,
    });

    return sendProductList(res, products, pagination);
  } catch (error) {
    return next(mapProductError(error));
  }
}

/**
 * GET /api/products/:id
 * Public product details. Inactive products and products from inactive stores
 * are hidden from public callers.
 */
export async function getProductById(req, res, next) {
  try {
    const productId = requireObjectId(req.params?.id, "product id");
    const product = await Product.findById(productId);

    if (!product || !product.isActive || !product.storeId) {
      throw new ApiError(404, "Product not found.");
    }

    const store = await Store.findById(product.storeId);
    if (!store || !store.isActive) {
      throw new ApiError(404, "Product not found.");
    }

    return res.status(200).json({
      success: true,
      data: {
        product: product.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapProductError(error));
  }
}

// ---------------------------------------------------------------------------
// Store Manager operations
// ---------------------------------------------------------------------------

/**
 * GET /api/products/my-store
 * List products belonging only to the authenticated manager's assigned store.
 */
export async function listMyStoreProducts(req, res, next) {
  try {
    const store = await resolveManagerStore(req);
    const { page, limit, search, category, sort } = parseListQuery(req.query);

    const filter = { storeId: String(store._id) };
    if (category) {
      filter.category = category;
    }
    if (search) {
      filter.$text = { $search: search };
    }

    const { products, pagination } = await findProductsPage({
      filter,
      page,
      limit,
      sort,
    });

    return sendProductList(res, products, pagination);
  } catch (error) {
    return next(mapProductError(error));
  }
}

/**
 * POST /api/products
 * Store managers create products only for their own active assigned store.
 */
export async function createMyStoreProduct(req, res, next) {
  try {
    const body = getBody(req);
    assertNoManagerForbiddenFields(body);

    const store = await resolveManagerStore(req);
    if (!store.isActive) {
      throw new ApiError(403, "Forbidden: assigned store is inactive.");
    }

    const productData = pickFields(body, PRODUCT_MUTABLE_FIELDS);
    const product = new Product({
      ...productData,
      storeId: store._id,
      isActive: true,
      isFeatured: false,
    });

    await product.validate();
    await product.save();

    return res.status(201).json({
      success: true,
      message: "Product created successfully.",
      data: {
        product: product.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapProductError(error));
  }
}

/**
 * PATCH /api/products/:id
 * Store managers update only products belonging to their assigned store.
 */
export async function updateMyStoreProduct(req, res, next) {
  try {
    const productId = requireObjectId(req.params?.id, "product id");
    const body = getBody(req);

    assertNoManagerForbiddenFields(body);

    const updates = pickFields(body, PRODUCT_MUTABLE_FIELDS);
    if (Object.keys(updates).length === 0) {
      throw new ApiError(400, "No valid fields provided for update.");
    }

    const store = await resolveManagerStore(req);
    const product = await Product.findById(productId);

    if (!product) {
      throw new ApiError(404, "Product not found.");
    }

    assertProductOwnedByStore(product, store._id);

    Object.assign(product, updates);
    await product.validate();
    await product.save();

    return res.status(200).json({
      success: true,
      message: "Product updated successfully.",
      data: {
        product: product.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapProductError(error));
  }
}

/**
 * DELETE /api/products/:id
 * Store managers soft deactivate only their own store's products.
 */
export async function deactivateMyStoreProduct(req, res, next) {
  try {
    const productId = requireObjectId(req.params?.id, "product id");
    const store = await resolveManagerStore(req);
    const product = await Product.findById(productId);

    if (!product) {
      throw new ApiError(404, "Product not found.");
    }

    assertProductOwnedByStore(product, store._id);

    return await respondProductDeactivated(product, res);
  } catch (error) {
    return next(mapProductError(error));
  }
}

// ---------------------------------------------------------------------------
// Admin operations
// ---------------------------------------------------------------------------

/**
 * POST /api/products/admin
 * Admins create products for any existing active store.
 */
export async function createProductAdmin(req, res, next) {
  try {
    const body = getBody(req);
    const storeId = requireObjectId(body.storeId, "storeId");

    const productData = pickFields(body, ADMIN_CREATE_FIELDS);
    if (
      Object.hasOwn(productData, "isFeatured") &&
      typeof productData.isFeatured !== "boolean"
    ) {
      throw new ApiError(400, "isFeatured must be a boolean value.");
    }

    const product = new Product({
      ...productData,
      storeId,
      isActive: true,
    });

    await product.validate();

    const store = await Store.findById(storeId);
    if (!store) {
      throw new ApiError(400, "Assigned store does not exist.");
    }
    if (!store.isActive) {
      throw new ApiError(400, "Products can only be assigned to an active store.");
    }

    await product.save();

    return res.status(201).json({
      success: true,
      message: "Product created successfully.",
      data: {
        product: product.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapProductError(error));
  }
}

/**
 * PATCH /api/products/admin/:id
 * Admins update any product, reassign it to an existing active store, and
 * activate/deactivate it while keeping active products under active stores.
 */
export async function updateProductAdmin(req, res, next) {
  try {
    const productId = requireObjectId(req.params?.id, "product id");
    const body = getBody(req);

    const hasStoreField = Object.hasOwn(body, "storeId");
    const updates = pickFields(body, ADMIN_UPDATE_FIELDS);

    if (!hasStoreField && Object.keys(updates).length === 0) {
      throw new ApiError(400, "No valid fields provided for update.");
    }

    if (
      Object.hasOwn(updates, "isActive") &&
      typeof updates.isActive !== "boolean"
    ) {
      throw new ApiError(400, "isActive must be a boolean value.");
    }

    if (
      Object.hasOwn(updates, "isFeatured") &&
      typeof updates.isFeatured !== "boolean"
    ) {
      throw new ApiError(400, "isFeatured must be a boolean value.");
    }

    const nextStoreId = hasStoreField
      ? requireObjectId(body.storeId, "storeId")
      : null;

    const product = await Product.findById(productId);
    if (!product) {
      throw new ApiError(404, "Product not found.");
    }

    if (hasStoreField) {
      const nextStore = await Store.findById(nextStoreId);
      if (!nextStore) {
        throw new ApiError(400, "Assigned store does not exist.");
      }
      if (!nextStore.isActive) {
        throw new ApiError(
          400,
          "Products can only be assigned to an active store."
        );
      }
    }

    if (updates.isActive === true && !hasStoreField) {
      const currentStore = await Store.findById(product.storeId);
      if (!currentStore) {
        throw new ApiError(400, "Assigned store does not exist.");
      }
      if (!currentStore.isActive) {
        throw new ApiError(
          400,
          "Active products must belong to an active store."
        );
      }
    }

    Object.assign(product, updates);
    if (hasStoreField) {
      product.storeId = nextStoreId;
    }

    await product.validate();
    await product.save();

    return res.status(200).json({
      success: true,
      message: "Product updated successfully.",
      data: {
        product: product.toPublicJSON(),
      },
    });
  } catch (error) {
    return next(mapProductError(error));
  }
}

/**
 * DELETE /api/products/admin/:id
 * Admins soft deactivate any product. The document is retained.
 */
export async function deactivateProductAdmin(req, res, next) {
  try {
    const productId = requireObjectId(req.params?.id, "product id");
    const product = await Product.findById(productId);

    if (!product) {
      throw new ApiError(404, "Product not found.");
    }

    return await respondProductDeactivated(product, res);
  } catch (error) {
    return next(mapProductError(error));
  }
}
