import mongoose from "mongoose";
import Product from "../models/Product.js";
import Store from "../models/Store.js";
import User from "../models/User.js";
import ApiError from "../utils/ApiError.js";
import { USER_ROLES } from "../utils/constants.js";
import PRODUCT_SORT_OPTIONS from "../utils/productSortOptions.js";

const DEFAULT_PAGE = 1;
const MAX_PAGE = 1_000_000;
const MAX_SEARCH_LENGTH = 100;
const MAX_CATEGORY_LENGTH = 60;
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

const STORE_PROJECTION =
  "name slug description logo banner address phone email managerId isActive createdAt updatedAt";
const PRODUCT_PROJECTION =
  "name slug description price discountPrice category brand images stock unit storeId isActive isFeatured createdAt updatedAt";
const STORE_SUMMARY_PROJECTION = "name slug logo isActive";
const MANAGER_SUMMARY_PROJECTION =
  "name email phone role isActive assignedStoreId";

const STORE_SORT_OPTIONS = Object.freeze({
  newest: Object.freeze({ createdAt: -1, _id: -1 }),
  oldest: Object.freeze({ createdAt: 1, _id: 1 }),
  name_asc: Object.freeze({ name: 1, _id: 1 }),
  name_desc: Object.freeze({ name: -1, _id: -1 }),
});

const STORE_QUERY_FIELDS = new Set([
  "page",
  "limit",
  "search",
  "isActive",
  "managerId",
  "sort",
]);
const PRODUCT_QUERY_FIELDS = new Set([
  "page",
  "limit",
  "search",
  "category",
  "storeId",
  "isActive",
  "isFeatured",
  "sort",
]);

function getQuery(req) {
  const query = req.query;
  return query && typeof query === "object" && !Array.isArray(query)
    ? query
    : {};
}

function assertAllowedQueryFields(query, allowedFields, resourceName) {
  const unexpectedFields = Object.keys(query).filter(
    (field) => !allowedFields.has(field)
  );

  if (unexpectedFields.length > 0) {
    throw new ApiError(
      400,
      `Unexpected query parameter(s) in Admin ${resourceName} request: ${unexpectedFields.join(", ")}.`
    );
  }
}

function parsePositiveInteger(rawValue, fieldName, fallback, maximum) {
  if (rawValue === undefined) return fallback;
  if (typeof rawValue !== "string" || !/^\d+$/.test(rawValue.trim())) {
    throw new ApiError(400, `${fieldName} must be a positive integer.`);
  }

  const value = Number(rawValue.trim());
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new ApiError(
      400,
      `${fieldName} must be between 1 and ${maximum}.`
    );
  }
  return value;
}

function parsePageAndLimit(query, maxLimit, defaultLimit = 10) {
  const page = parsePositiveInteger(
    query.page,
    "page",
    DEFAULT_PAGE,
    MAX_PAGE
  );
  const limit = parsePositiveInteger(
    query.limit,
    "limit",
    defaultLimit,
    maxLimit
  );
  return { page, limit };
}

function parseSearch(rawValue) {
  if (rawValue === undefined) return null;
  if (typeof rawValue !== "string") {
    throw new ApiError(400, "search must be a single string value.");
  }

  const search = rawValue.trim();
  if (!search) return null;
  if (search.length > MAX_SEARCH_LENGTH) {
    throw new ApiError(
      400,
      `search cannot exceed ${MAX_SEARCH_LENGTH} characters.`
    );
  }
  return search;
}

function parseBooleanFilter(rawValue, fieldName) {
  if (rawValue === undefined) return null;
  if (
    typeof rawValue !== "string" ||
    (rawValue !== "true" && rawValue !== "false")
  ) {
    throw new ApiError(400, `${fieldName} must be either "true" or "false".`);
  }
  return rawValue === "true";
}

function parseObjectIdFilter(rawValue, fieldName) {
  if (rawValue === undefined) return null;
  if (
    typeof rawValue !== "string" ||
    !OBJECT_ID_PATTERN.test(rawValue) ||
    !mongoose.isValidObjectId(rawValue)
  ) {
    throw new ApiError(400, `Invalid ${fieldName}.`);
  }
  return rawValue;
}

function parseSort(rawValue, options) {
  if (rawValue === undefined) return options.newest;
  if (typeof rawValue !== "string") {
    throw new ApiError(
      400,
      `sort must be one of: ${Object.keys(options).join(", ")}.`
    );
  }
  const key = rawValue.trim();
  if (!Object.hasOwn(options, key)) {
    throw new ApiError(
      400,
      `sort must be one of: ${Object.keys(options).join(", ")}.`
    );
  }
  return options[key];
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

function getId(value) {
  if (value === null || value === undefined) return null;
  return String(value._id ?? value);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function serializeManager(manager) {
  if (!manager) return null;
  return {
    id: getId(manager),
    name: manager.name,
    email: manager.email,
    phone: manager.phone ?? null,
    role: manager.role,
    isActive: Boolean(manager.isActive),
    assignedStoreId: getId(manager.assignedStoreId),
  };
}

async function loadManagerSummaries(stores) {
  const managerIds = [
    ...new Set(
      stores.map((store) => getId(store.managerId)).filter(Boolean)
    ),
  ];
  if (managerIds.length === 0) return new Map();

  const managers = await User.find({
    _id: { $in: managerIds },
    role: USER_ROLES.STORE_MANAGER,
  })
    .select(MANAGER_SUMMARY_PROJECTION)
    .lean();

  return new Map((managers || []).map((manager) => [getId(manager), manager]));
}

function serializeStore(store, managers) {
  const managerId = getId(store.managerId);
  const manager = managerId ? managers.get(managerId) : null;

  return {
    id: getId(store),
    name: store.name,
    slug: store.slug,
    description: store.description,
    logo: store.logo ?? null,
    banner: store.banner ?? null,
    address: store.address,
    phone: store.phone,
    email: store.email,
    managerId,
    manager: serializeManager(manager),
    isActive: Boolean(store.isActive),
    createdAt: store.createdAt,
    updatedAt: store.updatedAt,
  };
}

async function loadStoreSummaries(products) {
  const storeIds = [
    ...new Set(
      products.map((product) => getId(product.storeId)).filter(Boolean)
    ),
  ];
  if (storeIds.length === 0) return new Map();

  const stores = await Store.find({ _id: { $in: storeIds } })
    .select(STORE_SUMMARY_PROJECTION)
    .lean();

  return new Map((stores || []).map((store) => [getId(store), store]));
}

function serializeStoreSummary(store) {
  if (!store) return null;
  return {
    id: getId(store),
    name: store.name,
    slug: store.slug,
    logo: store.logo ?? null,
    isActive: Boolean(store.isActive),
  };
}

function serializeProduct(product, stores) {
  const storeId = getId(product.storeId);
  return {
    id: getId(product),
    name: product.name,
    slug: product.slug,
    description: product.description,
    price: product.price,
    discountPrice: product.discountPrice ?? null,
    category: product.category,
    brand: product.brand ?? null,
    images: Array.isArray(product.images)
      ? product.images.map((image) => String(image))
      : [],
    stock: product.stock,
    unit: product.unit,
    storeId,
    store: serializeStoreSummary(storeId ? stores.get(storeId) : null),
    isActive: Boolean(product.isActive),
    isFeatured: Boolean(product.isFeatured),
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
  };
}

function mapReadError(error, resourceName) {
  if (error instanceof ApiError) return error;
  const wrapped = new ApiError(
    500,
    `Unable to load Admin ${resourceName}.`
  );
  wrapped.cause = error;
  return wrapped;
}

function isValidObjectId(value) {
  return (
    typeof value === "string" &&
    OBJECT_ID_PATTERN.test(value) &&
    mongoose.isValidObjectId(value)
  );
}

export async function listAdminStores(req, res, next) {
  try {
    const query = getQuery(req);
    assertAllowedQueryFields(query, STORE_QUERY_FIELDS, "Store");
    const { page, limit } = parsePageAndLimit(query, 50);
    const search = parseSearch(query.search);
    const isActive = parseBooleanFilter(query.isActive, "isActive");
    const managerId = parseObjectIdFilter(query.managerId, "managerId");
    const sort = parseSort(query.sort, STORE_SORT_OPTIONS);

    const filter = {};
    if (isActive !== null) filter.isActive = isActive;
    if (managerId) filter.managerId = managerId;
    if (search) {
      const pattern = new RegExp(escapeRegExp(search), "i");
      filter.$or = [
        { name: pattern },
        { slug: pattern },
        { address: pattern },
      ];
    }

    const skip = (page - 1) * limit;
    const [stores, total] = await Promise.all([
      Store.find(filter)
        .select(STORE_PROJECTION)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .lean(),
      Store.countDocuments(filter),
    ]);
    const storeList = stores || [];
    const managers = await loadManagerSummaries(storeList);

    return res.status(200).json({
      success: true,
      data: {
        stores: storeList.map((store) => serializeStore(store, managers)),
        pagination: buildPagination(page, limit, total),
      },
    });
  } catch (error) {
    return next(mapReadError(error, "Stores"));
  }
}

export async function getAdminStoreDetails(req, res, next) {
  try {
    const storeId = req.params?.id;
    if (!isValidObjectId(storeId)) {
      throw new ApiError(400, "Invalid store identifier.");
    }

    const store = await Store.findById(storeId)
      .select(STORE_PROJECTION)
      .lean();
    if (!store) {
      throw new ApiError(404, "Store not found.");
    }

    const managers = await loadManagerSummaries([store]);
    return res.status(200).json({
      success: true,
      data: {
        store: serializeStore(store, managers),
      },
    });
  } catch (error) {
    return next(mapReadError(error, "Store details"));
  }
}

export async function listAdminProducts(req, res, next) {
  try {
    const query = getQuery(req);
    assertAllowedQueryFields(query, PRODUCT_QUERY_FIELDS, "Product");
    const { page, limit } = parsePageAndLimit(query, 60, 12);
    const search = parseSearch(query.search);
    const isActive = parseBooleanFilter(query.isActive, "isActive");
    const isFeatured = parseBooleanFilter(query.isFeatured, "isFeatured");
    const storeId = parseObjectIdFilter(query.storeId, "storeId");
    const sort = parseSort(query.sort, PRODUCT_SORT_OPTIONS);

    let category = null;
    if (query.category !== undefined) {
      if (typeof query.category !== "string") {
        throw new ApiError(400, "category must be a single string value.");
      }
      category = query.category.trim().replace(/\s+/g, " ").toLowerCase();
      if (category.length > MAX_CATEGORY_LENGTH) {
        throw new ApiError(
          400,
          `category cannot exceed ${MAX_CATEGORY_LENGTH} characters.`
        );
      }
      if (!category) category = null;
    }

    const filter = {};
    if (search) filter.$text = { $search: search };
    if (category) filter.category = category;
    if (storeId) filter.storeId = storeId;
    if (isActive !== null) filter.isActive = isActive;
    if (isFeatured !== null) filter.isFeatured = isFeatured;

    const skip = (page - 1) * limit;
    const [products, total] = await Promise.all([
      Product.find(filter)
        .select(PRODUCT_PROJECTION)
        .sort(sort)
        .skip(skip)
        .limit(limit)
        .lean(),
      Product.countDocuments(filter),
    ]);
    const productList = products || [];
    const stores = await loadStoreSummaries(productList);

    return res.status(200).json({
      success: true,
      data: {
        products: productList.map((product) =>
          serializeProduct(product, stores)
        ),
        pagination: buildPagination(page, limit, total),
      },
    });
  } catch (error) {
    return next(mapReadError(error, "Products"));
  }
}

export async function getAdminProductDetails(req, res, next) {
  try {
    const productId = req.params?.id;
    if (!isValidObjectId(productId)) {
      throw new ApiError(400, "Invalid product identifier.");
    }

    const product = await Product.findById(productId)
      .select(PRODUCT_PROJECTION)
      .lean();
    if (!product) {
      throw new ApiError(404, "Product not found.");
    }

    const stores = await loadStoreSummaries([product]);
    return res.status(200).json({
      success: true,
      data: {
        product: serializeProduct(product, stores),
      },
    });
  } catch (error) {
    return next(mapReadError(error, "Product details"));
  }
}
