import crypto from "node:crypto";
import mongoose from "mongoose";
import Cart from "../models/Cart.js";
import Order, {
  ORDER_STATUSES,
  ORDER_STATUS_VALUES,
  PAYMENT_METHODS,
  PAYMENT_METHOD_VALUES,
  PAYMENT_STATUSES,
  PAYMENT_STATUS_VALUES,
} from "../models/Order.js";
import Product from "../models/Product.js";
import Store from "../models/Store.js";
import User from "../models/User.js";
import ApiError from "../utils/ApiError.js";
import { getDeliveryFee } from "../config/orderConfig.js";
import { getStripeConfig } from "../config/stripeConfig.js";
import { stripeGateway } from "../services/stripeService.js";
import { createInvoicePdf } from "../services/invoicePdfService.js";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;
const PHONE_PATTERN = /^\+?[0-9][0-9\s\-()]{6,19}$/;

const CREATE_ORDER_FIELDS = Object.freeze(["paymentMethod", "deliveryInfo"]);
const DELIVERY_INFO_FIELDS = Object.freeze(["name", "phone", "address"]);
const LIST_QUERY_FIELDS = Object.freeze(["page", "limit"]);
const MANAGER_LIST_QUERY_FIELDS = Object.freeze(["page", "limit", "status"]);
const ADMIN_LIST_QUERY_FIELDS = Object.freeze([
  "page",
  "limit",
  "status",
  "paymentStatus",
  "paymentMethod",
  "storeId",
  "customerId",
]);
const STATUS_UPDATE_FIELDS = Object.freeze(["status"]);
// Explicit projection for Customer summaries. Sensitive auth fields are never
// selected or serialized by admin order monitoring endpoints.
const CUSTOMER_SUMMARY_PROJECTION = "name email phone isActive";

// Statuses a store manager may transition to from each current order status.
// Terminal states (delivered, cancelled) have no outgoing transitions.
const MANAGER_ALLOWED_TRANSITIONS = Object.freeze({
  [ORDER_STATUSES.PENDING]: Object.freeze([
    ORDER_STATUSES.CONFIRMED,
    ORDER_STATUSES.CANCELLED,
  ]),
  [ORDER_STATUSES.CONFIRMED]: Object.freeze([
    ORDER_STATUSES.READY_FOR_DELIVERY,
    ORDER_STATUSES.CANCELLED,
  ]),
  [ORDER_STATUSES.READY_FOR_DELIVERY]: Object.freeze([
    ORDER_STATUSES.OUT_FOR_DELIVERY,
  ]),
  [ORDER_STATUSES.OUT_FOR_DELIVERY]: Object.freeze([
    ORDER_STATUSES.DELIVERED,
  ]),
  [ORDER_STATUSES.DELIVERED]: Object.freeze([]),
  [ORDER_STATUSES.CANCELLED]: Object.freeze([]),
});

const MANAGER_STATUS_NOTES = Object.freeze({
  [ORDER_STATUSES.CONFIRMED]: "Order confirmed by store manager.",
  [ORDER_STATUSES.READY_FOR_DELIVERY]:
    "Order marked ready for delivery by store manager.",
  [ORDER_STATUSES.OUT_FOR_DELIVERY]:
    "Order marked out for delivery by store manager.",
  [ORDER_STATUSES.DELIVERED]: "Order marked delivered by store manager.",
  [ORDER_STATUSES.CANCELLED]: "Order cancelled by store manager.",
});

const DEFAULT_PAGE = 1;
const DEFAULT_PAGE_LIMIT = 10;
const MAX_PAGE_LIMIT = 50;
const MAX_ORDER_NUMBER_ATTEMPTS = 5;

// ---------------------------------------------------------------------------
// Validation and utility helpers
// ---------------------------------------------------------------------------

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

/**
 * Resolve the authenticated customer's id strictly from the authenticated
 * request context. No customer id from params, query, or body is ever trusted.
 */
function requireCustomerId(req) {
  const userId = req.user?.id;
  if (!isValidObjectId(userId)) {
    throw new ApiError(401, "Unauthorized: authentication required.");
  }
  return String(userId);
}

function isPositiveInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function toMinorUnits(value) {
  return Math.round(value * 100);
}

function fromMinorUnits(value) {
  return value / 100;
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

function assertAllowedBodyFields(body) {
  assertAllowedFields(
    body,
    CREATE_ORDER_FIELDS,
    "Unexpected field(s) in order request"
  );
}

function validatePaymentMethod(value) {
  if (value === undefined || value === null || value === "") {
    throw new ApiError(400, "paymentMethod is required.");
  }

  if (value !== PAYMENT_METHODS.COD) {
    throw new ApiError(
      400,
      'Only cash on delivery ("cod") is currently supported on this order route.'
    );
  }

  return PAYMENT_METHODS.COD;
}

function validateDeliveryInfo(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(
      400,
      "deliveryInfo must be an object with name, phone, and address."
    );
  }

  assertAllowedFields(
    value,
    DELIVERY_INFO_FIELDS,
    "Unexpected field(s) in deliveryInfo"
  );

  const name = typeof value.name === "string" ? value.name.trim() : "";
  if (name.length < 2 || name.length > 80) {
    throw new ApiError(
      400,
      "deliveryInfo.name must be between 2 and 80 characters."
    );
  }

  const phone = typeof value.phone === "string" ? value.phone.trim() : "";
  if (
    phone.length === 0 ||
    phone.length > 20 ||
    !PHONE_PATTERN.test(phone)
  ) {
    throw new ApiError(
      400,
      "Please provide a valid delivery contact number."
    );
  }

  const address = typeof value.address === "string" ? value.address.trim() : "";
  if (address.length < 5 || address.length > 300) {
    throw new ApiError(
      400,
      "deliveryInfo.address must be between 5 and 300 characters."
    );
  }

  return { name, phone, address };
}

function parsePagination(query, allowedFields = LIST_QUERY_FIELDS) {
  const unexpected = Object.keys(query).filter(
    (key) => !allowedFields.includes(key)
  );
  if (unexpected.length > 0) {
    throw new ApiError(
      400,
      `Unexpected query parameter(s) in order request: ${unexpected.join(", ")}.`
    );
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

  const page = parsePositiveInteger(query.page, "page", DEFAULT_PAGE);
  const limit = parsePositiveInteger(query.limit, "limit", DEFAULT_PAGE_LIMIT);

  if (limit > MAX_PAGE_LIMIT) {
    throw new ApiError(400, `limit cannot exceed ${MAX_PAGE_LIMIT}.`);
  }

  return { page, limit };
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

function validateManagerStatus(value) {
  if (value === undefined || value === null || value === "") {
    throw new ApiError(400, "status is required.");
  }

  if (typeof value !== "string" || !ORDER_STATUS_VALUES.includes(value)) {
    throw new ApiError(
      400,
      `Unsupported order status. status must be one of: ${ORDER_STATUS_VALUES.join(", ")}.`
    );
  }

  return value;
}

function parseManagerOrderListQuery(query) {
  const { page, limit } = parsePagination(query, MANAGER_LIST_QUERY_FIELDS);
  const status =
    query.status === undefined ? null : validateManagerStatus(query.status);

  return { page, limit, status };
}

function validateEnumFilter(value, allowedValues, fieldName) {
  if (typeof value !== "string" || !allowedValues.includes(value)) {
    throw new ApiError(
      400,
      `Invalid ${fieldName}. ${fieldName} must be one of: ${allowedValues.join(", ")}.`
    );
  }

  return value;
}

/**
 * Parse and validate admin order monitoring query parameters. Only the
 * whitelisted filters are accepted, and every value is validated before any
 * database query is built. Client-supplied operators or objects are rejected.
 */
function parseAdminOrderListQuery(query) {
  const { page, limit } = parsePagination(query, ADMIN_LIST_QUERY_FIELDS);

  return {
    page,
    limit,
    status:
      query.status === undefined
        ? null
        : validateEnumFilter(query.status, ORDER_STATUS_VALUES, "status"),
    paymentStatus:
      query.paymentStatus === undefined
        ? null
        : validateEnumFilter(
            query.paymentStatus,
            PAYMENT_STATUS_VALUES,
            "paymentStatus"
          ),
    paymentMethod:
      query.paymentMethod === undefined
        ? null
        : validateEnumFilter(
            query.paymentMethod,
            PAYMENT_METHOD_VALUES,
            "paymentMethod"
          ),
    storeId:
      query.storeId === undefined
        ? null
        : requireObjectId(query.storeId, "storeId"),
    customerId:
      query.customerId === undefined
        ? null
        : requireObjectId(query.customerId, "customerId"),
  };
}

function isDuplicateOrderNumberError(error) {
  return (
    error?.code === 11000 &&
    (error.keyPattern?.orderNumber === 1 ||
      error.keyValue?.orderNumber !== undefined ||
      /orderNumber/i.test(String(error.message || "")))
  );
}

/**
 * Map Mongoose/driver errors to safe API errors so internal details are never
 * exposed to clients.
 */
function mapOrderError(error) {
  if (error instanceof ApiError) {
    return error;
  }

  if (error?.name === "ValidationError") {
    const firstError = Object.values(error.errors || {})[0];

    if (
      !firstError ||
      firstError.kind === "CastError" ||
      firstError.name === "CastError"
    ) {
      return new ApiError(400, "Please provide valid order details.");
    }

    return new ApiError(
      400,
      firstError.message || "Please provide valid order details."
    );
  }

  if (error?.name === "CastError") {
    return new ApiError(400, "Invalid order identifier or field value.");
  }

  if (error?.name === "VersionError") {
    return new ApiError(
      409,
      "Order was modified by another request. Please try again."
    );
  }

  if (error?.code === 11000) {
    return new ApiError(409, "Order conflict. Please try again.");
  }

  const wrapped = new ApiError(500, "Unable to complete the order request.");
  wrapped.cause = error;
  return wrapped;
}

// ---------------------------------------------------------------------------
// Order assembly helpers (trusted server-side data only)
// ---------------------------------------------------------------------------

function generateOrderNumber(now = new Date()) {
  const datePart = now.toISOString().slice(0, 10).replace(/-/g, "");
  const randomPart = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `GB-${datePart}-${randomPart}`;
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

function serializeCustomerSummary(customer) {
  if (!customer) return null;

  return {
    id: String(customer._id),
    name: customer.name,
    email: customer.email,
    phone: customer.phone ?? null,
    isActive: customer.isActive,
  };
}

function serializeOrderForResponse(order, store) {
  return {
    ...order.toPublicJSON(),
    isDirectPurchase:
      order.paymentMethod === PAYMENT_METHODS.STRIPE && !order.stripeCartId,
    store: serializeStoreSummary(store),
  };
}

function serializeAdminOrderDetails(order, store, customer) {
  return {
    ...serializeOrderForResponse(order, store),
    customer: serializeCustomerSummary(customer),
  };
}

function buildOrderSummary(order, store) {
  const data = order.toPublicJSON();
  const itemCount = data.items.reduce(
    (total, item) =>
      total + (Number.isSafeInteger(item.quantity) ? item.quantity : 0),
    0
  );

  return {
    id: data.id,
    orderNumber: data.orderNumber,
    storeId: data.storeId,
    storeName: store?.name ?? null,
    status: data.status,
    paymentMethod: data.paymentMethod,
    paymentStatus: data.paymentStatus,
    totalAmount: data.totalAmount,
    itemCount,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

function buildAdminOrderSummary(order, store, customer) {
  const data = order.toPublicJSON();
  const itemCount = data.items.reduce(
    (total, item) =>
      total + (Number.isSafeInteger(item.quantity) ? item.quantity : 0),
    0
  );

  return {
    id: data.id,
    orderNumber: data.orderNumber,
    orderDate: data.createdAt,
    storeId: data.storeId,
    storeName: store?.name ?? null,
    store: serializeStoreSummary(store),
    customerId: data.customerId,
    customerName: customer?.name ?? null,
    customer: serializeCustomerSummary(customer),
    status: data.status,
    paymentMethod: data.paymentMethod,
    paymentStatus: data.paymentStatus,
    subtotal: data.subtotal,
    discountAmount: data.discountAmount,
    deliveryFee: data.deliveryFee,
    totalAmount: data.totalAmount,
    itemCount,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

function validateCartForOrder(cart) {
  const rawItems = Array.isArray(cart?.items) ? cart.items : [];

  if (rawItems.length === 0) {
    throw new ApiError(
      409,
      "Your cart is empty. Add items to your cart before placing an order."
    );
  }

  const storeId = cart?.storeId ? String(cart.storeId) : "";
  if (!isValidObjectId(storeId)) {
    throw new ApiError(
      409,
      "Your cart is missing a valid store. Please clear your cart and try again."
    );
  }

  const seenProductIds = new Set();
  const items = rawItems.map((item) => {
    const productId = item?.productId ? String(item.productId) : "";

    if (!isValidObjectId(productId)) {
      throw new ApiError(
        409,
        "Your cart contains an invalid product reference. Please clear your cart and try again."
      );
    }

    if (seenProductIds.has(productId)) {
      throw new ApiError(
        409,
        "Your cart contains duplicate products. Please refresh your cart and try again."
      );
    }
    seenProductIds.add(productId);

    if (!isPositiveInteger(item.quantity)) {
      throw new ApiError(
        409,
        "Your cart contains an invalid item quantity. Please update or clear your cart and try again."
      );
    }

    return { productId, quantity: item.quantity };
  });

  return { storeId, items };
}

function buildOrderSnapshot({ cartItems, productsById, storeId }) {
  const items = [];
  let subtotalMinor = 0;
  let discountMinor = 0;

  for (const cartItem of cartItems) {
    const product = productsById.get(cartItem.productId);

    if (!product) {
      throw new ApiError(
        409,
        "A product in your cart is no longer available. Please update your cart and try again."
      );
    }

    if (!product.isActive) {
      throw new ApiError(
        409,
        `Product "${product.name}" is no longer available.`
      );
    }

    if (!product.storeId || String(product.storeId) !== storeId) {
      throw new ApiError(
        409,
        `Product "${product.name}" is no longer available from this cart's store.`
      );
    }

    const rawOriginalPrice = product.price;
    const rawEffectivePrice =
      product.discountPrice !== null && product.discountPrice !== undefined
        ? product.discountPrice
        : product.price;

    if (
      typeof rawOriginalPrice !== "number" ||
      !Number.isFinite(rawOriginalPrice) ||
      typeof rawEffectivePrice !== "number" ||
      !Number.isFinite(rawEffectivePrice)
    ) {
      throw new ApiError(
        409,
        `Product "${product.name}" has invalid pricing.`
      );
    }

    const originalUnitMinor = toMinorUnits(rawOriginalPrice);
    const effectiveUnitMinor = toMinorUnits(rawEffectivePrice);

    if (
      originalUnitMinor <= 0 ||
      effectiveUnitMinor <= 0 ||
      effectiveUnitMinor > originalUnitMinor
    ) {
      throw new ApiError(
        409,
        `Product "${product.name}" has invalid pricing.`
      );
    }

    const quantity = cartItem.quantity;
    const stock = product.stock;

    if (!Number.isSafeInteger(stock) || stock < quantity) {
      const availableStock =
        Number.isSafeInteger(stock) && stock > 0 ? stock : 0;
      throw new ApiError(
        409,
        `Insufficient stock for "${product.name}". Only ${availableStock} available.`
      );
    }

    const discountPerUnitMinor = originalUnitMinor - effectiveUnitMinor;
    const lineOriginalMinor = originalUnitMinor * quantity;
    const lineDiscountMinor = discountPerUnitMinor * quantity;
    const lineSubtotalMinor = effectiveUnitMinor * quantity;

    if (
      !Number.isSafeInteger(lineOriginalMinor) ||
      !Number.isSafeInteger(lineDiscountMinor) ||
      !Number.isSafeInteger(lineSubtotalMinor)
    ) {
      throw new ApiError(
        409,
        `Product "${product.name}" has an invalid order amount.`
      );
    }

    subtotalMinor += lineOriginalMinor;
    discountMinor += lineDiscountMinor;

    const image =
      Array.isArray(product.images) && product.images.length > 0
        ? String(product.images[0])
        : null;

    items.push({
      productId: product._id,
      name: product.name,
      image,
      unit: product.unit,
      quantity,
      originalPrice: fromMinorUnits(originalUnitMinor),
      effectiveUnitPrice: fromMinorUnits(effectiveUnitMinor),
      discountPerUnit: fromMinorUnits(discountPerUnitMinor),
      discountAmount: fromMinorUnits(lineDiscountMinor),
      lineSubtotal: fromMinorUnits(lineSubtotalMinor),
    });
  }

  if (!Number.isSafeInteger(subtotalMinor) || !Number.isSafeInteger(discountMinor)) {
    throw new ApiError(409, "Order amounts are too large to process.");
  }

  const deliveryFee = getDeliveryFee();
  const deliveryFeeMinor = toMinorUnits(deliveryFee);
  const totalMinor = subtotalMinor - discountMinor + deliveryFeeMinor;

  if (!Number.isSafeInteger(totalMinor) || totalMinor < 0) {
    throw new ApiError(409, "Unable to calculate a valid order total.");
  }

  return {
    items,
    subtotal: fromMinorUnits(subtotalMinor),
    discountAmount: fromMinorUnits(discountMinor),
    deliveryFee: fromMinorUnits(deliveryFeeMinor),
    totalAmount: fromMinorUnits(totalMinor),
  };
}

function buildCartSnapshotFilter(cart, customerId) {
  const items = Array.isArray(cart.items) ? cart.items : [];
  const filter = {
    _id: cart._id,
    userId: customerId,
    storeId: cart.storeId,
    items: { $size: items.length },
  };

  if (items.length > 0) {
    filter.$and = items.map((item) => ({
      items: {
        $elemMatch: {
          productId: item.productId,
          quantity: item.quantity,
        },
      },
    }));
  }

  return filter;
}

function buildStripeCheckoutKey(customerId, cart, deliveryInfo) {
  const items = (Array.isArray(cart.items) ? cart.items : [])
    .map((item) => ({
      productId: String(item.productId),
      quantity: item.quantity,
    }))
    .sort((left, right) => left.productId.localeCompare(right.productId));

  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        customerId,
        cartId: String(cart._id),
        storeId: String(cart.storeId),
        items,
        deliveryInfo,
      })
    )
    .digest("hex");
}

function isAmbiguousStripeCheckoutFailure(error) {
  const status = Number.isInteger(error?.statusCode)
    ? error.statusCode
    : Number.isInteger(error?.status)
      ? error.status
      : Number.isInteger(error?.raw?.statusCode)
        ? error.raw.statusCode
        : undefined;
  const transportCode = String(error?.code || "").toUpperCase();
  const stripeType = String(error?.type || error?.name || "");

  return (
    status === 408 ||
    (Number.isInteger(status) && status >= 500) ||
    /CONNECTION|TIMEOUT/i.test(stripeType) ||
    /ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/.test(transportCode) ||
    error instanceof TypeError
  );
}

function getStripeSessionAmount(order) {
  return Math.round(order.totalAmount * 100);
}

function verifyStripeSessionForOrder(session, order, currency) {
  return (
    session &&
    session.mode === "payment" &&
    (!order.stripeCheckoutSessionId ||
      session.id === order.stripeCheckoutSessionId) &&
    session.client_reference_id === String(order._id) &&
    session.metadata?.orderId === String(order._id) &&
    session.metadata?.customerId === String(order.customerId) &&
    session.metadata?.orderNumber === order.orderNumber &&
    session.metadata?.checkoutKey === order.stripeCheckoutKey &&
    session.amount_total === getStripeSessionAmount(order) &&
    String(session.currency || "").toLowerCase() === currency
  );
}

async function createOrRetrieveStripeSession(order, stripeConfig) {
  const { clientUrl, currency } = stripeConfig;
  let session;

  if (order.stripeCheckoutSessionId) {
    session = await stripeGateway.retrieveCheckoutSession(
      order.stripeCheckoutSessionId
    );
    if (!verifyStripeSessionForOrder(session, order, currency)) {
      throw new ApiError(
        502,
        "Stripe Checkout session could not be verified for this order."
      );
    }

    if (session.status === "expired") {
      throw new ApiError(
        409,
        "This Stripe Checkout session expired. Wait for order cancellation to finish, then try again."
      );
    }

    return session;
  }

  const metadata = {
    orderId: String(order._id),
    customerId: String(order.customerId),
    orderNumber: order.orderNumber,
    checkoutKey: order.stripeCheckoutKey,
  };
  const lineItems = order.items.map((item) => ({
    price_data: {
      currency,
      unit_amount: Math.round(item.effectiveUnitPrice * 100),
      product_data: {
        name: `${item.name} (${item.unit})`,
      },
    },
    quantity: item.quantity,
  }));

  if (order.deliveryFee > 0) {
    lineItems.push({
      price_data: {
        currency,
        unit_amount: Math.round(order.deliveryFee * 100),
        product_data: { name: "Delivery fee" },
      },
      quantity: 1,
    });
  }

  session = await stripeGateway.createCheckoutSession(
    {
      mode: "payment",
      client_reference_id: String(order._id),
      metadata,
      payment_intent_data: { metadata },
      line_items: lineItems,
      success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${clientUrl}/payment/cancel?order_id=${order._id}`,
    },
    { idempotencyKey: `greenbasket-order-${order._id}` }
  );

  if (
    !session?.id ||
    !session.url ||
    !verifyStripeSessionForOrder(session, order, currency)
  ) {
    throw new ApiError(502, "Stripe did not return a valid Checkout session.");
  }

  const savedOrder = await Order.findOneAndUpdate(
    {
      _id: order._id,
      customerId: order.customerId,
      paymentMethod: PAYMENT_METHODS.STRIPE,
      paymentStatus: PAYMENT_STATUSES.UNPAID,
      status: ORDER_STATUSES.PENDING,
      stripeCheckoutSessionId: null,
    },
    { $set: { stripeCheckoutSessionId: session.id } },
    { new: true, runValidators: true }
  );

  if (!savedOrder) {
    const currentOrder = await Order.findOne({
      _id: order._id,
      customerId: order.customerId,
      stripeCheckoutSessionId: session.id,
    });
    if (!currentOrder) {
      throw new ApiError(
        409,
        "Order changed before the Stripe Checkout session could be saved."
      );
    }
    order.set(currentOrder.toObject());
  }

  order.stripeCheckoutSessionId = session.id;
  return session;
}

function serializeCheckoutSession(session, currency, order) {
  return {
    id: session.id,
    url:
      session.status === "open" &&
      order?.status === ORDER_STATUSES.PENDING &&
      order?.paymentStatus === PAYMENT_STATUSES.UNPAID
        ? session.url ?? null
        : null,
    currency,
    expiresAt: session.expires_at
      ? new Date(session.expires_at * 1000)
      : null,
  };
}

async function restoreDeductedStock(deducted) {
  for (const entry of deducted) {
    try {
      await Product.updateOne(
        { _id: entry.productId },
        { $inc: { stock: entry.quantity } }
      );
    } catch (error) {
      console.error(
        `Failed to restore stock for product ${entry.productId}:`,
        error?.message || error
      );
    }
  }
}

/**
 * Resolve the store manager's assigned store from trusted database records.
 * The client can never supply or override the store id used for order scoping.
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
      "Forbidden: you can only manage orders for your assigned store."
    );
  }

  if (!store.isActive) {
    throw new ApiError(403, "Forbidden: assigned store is inactive.");
  }

  return store;
}

/**
 * Restore stock for an order that was just atomically transitioned to
 * cancelled. Quantities come only from stored order item snapshots.
 *
 * MongoDB transactions are not available in this project, so restoration is
 * compensated best-effort: if a product update fails, already-restored stock is
 * decremented again and the order is reverted to its previous status/history.
 * This is NOT transaction-level atomicity; a failed compensation can leave
 * stock or status inconsistent and is logged for operators.
 */
export async function restoreCancelledOrderStockOrRollback(
  order,
  {
    orderScopeFilter,
    previousStatus,
    previousPaymentStatus,
    historyEntry,
  }
) {
  const restored = [];

  try {
    const items = Array.isArray(order?.items) ? order.items : [];

    for (const item of items) {
      const productId = item?.productId ? String(item.productId) : "";
      if (!isValidObjectId(productId)) {
        throw new Error(
          "Cancelled order contains an invalid product reference."
        );
      }

      if (!isPositiveInteger(item.quantity)) {
        throw new Error("Cancelled order contains an invalid item quantity.");
      }

      const result = await Product.updateOne(
        { _id: productId },
        { $inc: { stock: item.quantity } }
      );

      // A deleted product cannot receive restored stock. Skip it safely while
      // still restoring every other snapshot in the order.
      if (result && result.matchedCount === 0) {
        continue;
      }

      restored.push({ productId, quantity: item.quantity });
    }
  } catch (restoreError) {
    // Best-effort compensation: undo partial restorations and return the order
    // to its previous status so the cancellation can be retried safely.
    for (const entry of restored) {
      try {
        await Product.updateOne(
          { _id: entry.productId },
          { $inc: { stock: -entry.quantity } }
        );
      } catch (compensationError) {
        console.error(
          `Failed to undo stock restoration for product ${entry.productId}:`,
          compensationError?.message || compensationError
        );
      }
    }

    try {
      await Order.updateOne(
        { ...orderScopeFilter, status: ORDER_STATUSES.CANCELLED },
        {
          $set: {
            status: previousStatus,
            ...(previousPaymentStatus
              ? { paymentStatus: previousPaymentStatus }
              : {}),
          },
          $pull: {
            statusHistory: {
              status: ORDER_STATUSES.CANCELLED,
              changedAt: historyEntry.changedAt,
            },
          },
        }
      );
    } catch (compensationError) {
      console.error(
        "Failed to revert order status after stock restoration failure:",
        compensationError?.message || compensationError
      );
    }

    throw restoreError;
  }
}

// ---------------------------------------------------------------------------
// Customer order endpoints (route-level authenticate + customer guard)
// ---------------------------------------------------------------------------

/**
 * POST /api/orders
 * Place a Cash on Delivery order from the authenticated customer's cart.
 * Prices, discounts, delivery fee, and totals are recalculated from MongoDB.
 */
export async function createStripeCheckoutSession(req, res, next) {
  return createOrder(req, res, next, PAYMENT_METHODS.STRIPE);
}

export async function createBuyNowCodOrder(req, res, next) {
  return createOrder(req, res, next, PAYMENT_METHODS.COD, true);
}

export async function createBuyNowStripeCheckoutSession(req, res, next) {
  return createOrder(req, res, next, PAYMENT_METHODS.STRIPE, true);
}

export async function getCheckoutQuote(req, res, next) {
  try {
    const customerId = requireCustomerId(req);
    const body = getBody(req);
    assertAllowedFields(body, ["productId", "quantity"], "Unexpected field(s) in checkout quote request");

    let storeId;
    let cartItems;
    if (body.productId !== undefined || body.quantity !== undefined) {
      const productId = requireObjectId(body.productId, "product id");
      if (!isPositiveInteger(body.quantity)) {
        throw new ApiError(400, "quantity must be a positive integer.");
      }
      const product = await Product.findById(productId);
      if (!product?.storeId) throw new ApiError(409, "This product is no longer available.");
      storeId = String(product.storeId);
      cartItems = [{ productId, quantity: body.quantity }];
    } else {
      const cart = await Cart.findOne({ userId: customerId });
      ({ storeId, items: cartItems } = validateCartForOrder(cart));
    }

    const store = await Store.findById(storeId);
    if (!store || !store.isActive) throw new ApiError(409, "The selected store is currently unavailable.");
    const products = await Product.find({ _id: { $in: cartItems.map((item) => item.productId) } });
    const productsById = new Map((products || []).map((product) => [String(product._id), product]));
    const quote = buildOrderSnapshot({ cartItems, productsById, storeId });
    return res.status(200).json({ success: true, data: { quote: { storeId, ...quote } } });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

export async function createOrder(
  req,
  res,
  next,
  forcedPaymentMethod = null,
  buyNow = false
) {
  try {
    const customerId = requireCustomerId(req);
    const body = getBody(req);

    assertAllowedFields(
      body,
      buyNow ? ["deliveryInfo", "productId", "quantity"] : CREATE_ORDER_FIELDS,
      "Unexpected field(s) in order request"
    );
    const paymentMethod =
      forcedPaymentMethod || validatePaymentMethod(body.paymentMethod);
    if (
      forcedPaymentMethod &&
      body.paymentMethod !== undefined &&
      body.paymentMethod !== forcedPaymentMethod
    ) {
      throw new ApiError(
        400,
        "paymentMethod does not match this checkout route."
      );
    }
    const deliveryInfo = validateDeliveryInfo(body.deliveryInfo);
    const stripeConfig =
      paymentMethod === PAYMENT_METHODS.STRIPE ? getStripeConfig() : null;

    const cart = buyNow ? null : await Cart.findOne({ userId: customerId });
    let storeId;
    let cartItems;
    if (buyNow) {
      const productId = requireObjectId(body.productId, "product id");
      if (!isPositiveInteger(body.quantity)) {
        throw new ApiError(400, "quantity must be a positive integer.");
      }
      const product = await Product.findById(productId);
      if (!product || !product.storeId) {
        throw new ApiError(409, "This product is no longer available.");
      }
      storeId = String(product.storeId);
      cartItems = [{ productId, quantity: body.quantity }];
    } else {
      ({ storeId, items: cartItems } = validateCartForOrder(cart));
    }

    const stripeCheckoutKey =
      paymentMethod === PAYMENT_METHODS.STRIPE
        ? buyNow
          ? crypto.createHash("sha256").update(JSON.stringify({ customerId, productId: cartItems[0].productId, quantity: cartItems[0].quantity, deliveryInfo })).digest("hex")
          : buildStripeCheckoutKey(customerId, cart, deliveryInfo)
        : undefined;

    if (stripeCheckoutKey) {
      const activeOrder = await Order.findOne({
        stripeCheckoutKey,
        customerId,
        paymentMethod: PAYMENT_METHODS.STRIPE,
        paymentStatus: PAYMENT_STATUSES.UNPAID,
        status: ORDER_STATUSES.PENDING,
      });

      if (activeOrder) {
        const session = await createOrRetrieveStripeSession(
          activeOrder,
          stripeConfig
        );
        const currentOrder = await Order.findOne({
          _id: activeOrder._id,
          customerId,
        });
        if (currentOrder) {
          activeOrder.set(currentOrder.toObject());
        }
        if (
          activeOrder.paymentStatus !== PAYMENT_STATUSES.UNPAID ||
          activeOrder.status !== ORDER_STATUSES.PENDING
        ) {
          if (activeOrder.paymentStatus === PAYMENT_STATUSES.PAID) {
            const store = await Store.findById(String(activeOrder.storeId));
            return res.status(200).json({
              success: true,
              message: "Payment has already been confirmed.",
              data: {
                order: serializeOrderForResponse(activeOrder, store),
                checkoutSession: serializeCheckoutSession(
                  session,
                  activeOrder.currency || stripeConfig.currency,
                  activeOrder
                ),
              },
            });
          }

          throw new ApiError(
            409,
            "This Stripe order is no longer eligible for payment."
          );
        }
        const store = await Store.findById(String(activeOrder.storeId));
        return res.status(200).json({
          success: true,
          message:
            session.status === "complete"
              ? "Payment confirmation is pending."
              : "Existing Stripe Checkout session retrieved.",
          data: {
            order: serializeOrderForResponse(activeOrder, store),
            checkoutSession: serializeCheckoutSession(
              session,
              activeOrder.currency || stripeConfig.currency,
              activeOrder
            ),
          },
        });
      }

      const paidOrder = await Order.findOne({
        stripeCheckoutKey,
        customerId,
        paymentMethod: PAYMENT_METHODS.STRIPE,
        paymentStatus: PAYMENT_STATUSES.PAID,
      });
      if (paidOrder) {
        const clearedCart = buyNow || await Cart.findOneAndUpdate(
          buildCartSnapshotFilter(cart, customerId),
          { $set: { storeId: null, items: [] } },
          { new: true }
        );
        if (!clearedCart) {
          throw new ApiError(
            409,
            "The paid order was confirmed, but the cart changed and was not cleared."
          );
        }

        const store = await Store.findById(String(paidOrder.storeId));
        return res.status(200).json({
          success: true,
          message: "Payment has already been confirmed.",
          data: { order: serializeOrderForResponse(paidOrder, store) },
        });
      }
    }

    const store = await Store.findById(storeId);
    if (!store || !store.isActive) {
      throw new ApiError(
        409,
        "The store for this cart is currently unavailable."
      );
    }

    const productIds = cartItems.map((item) => item.productId);
    const products = await Product.find({ _id: { $in: productIds } });
    const productsById = new Map(
      (products || []).map((product) => [String(product._id), product])
    );

    const orderDraft = buildOrderSnapshot({
      cartItems,
      productsById,
      storeId,
    });

    const deducted = [];
    let order = null;

    try {
      // Reserve stock with guarded atomic decrements so stock can never go
      // negative even when several checkouts race for the same product.
      for (const item of orderDraft.items) {
        const updatedProduct = await Product.findOneAndUpdate(
          {
            _id: item.productId,
            isActive: true,
            storeId,
            stock: { $gte: item.quantity },
          },
          { $inc: { stock: -item.quantity } },
          { new: true }
        );

        if (!updatedProduct) {
          throw new ApiError(
            409,
            `Product "${item.name}" is no longer available in the requested quantity. Please review your cart and try again.`
          );
        }

        deducted.push({
          productId: item.productId,
          quantity: item.quantity,
        });
      }

      let lastCreateError = null;
      const stripeCurrency = stripeConfig?.currency ?? null;
      for (
        let attempt = 0;
        attempt < MAX_ORDER_NUMBER_ATTEMPTS;
        attempt += 1
      ) {
        try {
          order = await Order.create({
            orderNumber: generateOrderNumber(),
            customerId,
            storeId,
            items: orderDraft.items,
            deliveryInfo,
            subtotal: orderDraft.subtotal,
            discountAmount: orderDraft.discountAmount,
            deliveryFee: orderDraft.deliveryFee,
            totalAmount: orderDraft.totalAmount,
            paymentMethod,
            paymentStatus: PAYMENT_STATUSES.UNPAID,
            transactionId: null,
            paidAt: null,
            stripeCheckoutKey,
            stripeCartId:
              paymentMethod === PAYMENT_METHODS.STRIPE && !buyNow ? cart._id : null,
            currency: stripeCurrency,
            status: ORDER_STATUSES.PENDING,
            statusHistory: [
              {
                status: ORDER_STATUSES.PENDING,
                changedAt: new Date(),
                note:
                  paymentMethod === PAYMENT_METHODS.COD
                    ? "Order placed. Cash on delivery."
                    : "Order placed. Payment pending via Stripe.",
              },
            ],
          });
          lastCreateError = null;
          break;
        } catch (error) {
          lastCreateError = error;
          if (isDuplicateOrderNumberError(error)) {
            continue;
          }
          throw error;
        }
      }

      if (!order) {
        throw lastCreateError || new Error("Unable to create order.");
      }

      if (paymentMethod === PAYMENT_METHODS.STRIPE) {
        const session = await createOrRetrieveStripeSession(
          order,
          stripeConfig
        );
        if (order.paymentStatus === PAYMENT_STATUSES.PAID) {
          return res.status(200).json({
            success: true,
            message: "Payment has already been confirmed.",
            data: {
              order: serializeOrderForResponse(order, store),
              checkoutSession: serializeCheckoutSession(
                session,
                stripeCurrency,
                order
              ),
            },
          });
        }
        if (
          order.status !== ORDER_STATUSES.PENDING ||
          order.paymentStatus !== PAYMENT_STATUSES.UNPAID
        ) {
          throw new ApiError(
            409,
            "Order changed before Stripe Checkout completed. Review the order before trying again."
          );
        }
        return res.status(201).json({
          success: true,
          message: "Stripe Checkout session created.",
          data: {
            order: serializeOrderForResponse(order, store),
            checkoutSession: serializeCheckoutSession(
              session,
              stripeCurrency,
              order
            ),
          },
        });
      }

      // Clear COD carts only after order creation and stock reservation; Stripe
      // carts are cleared later by the verified payment webhook.
      const clearedCart = buyNow ? true : await Cart.findOneAndUpdate(
        buildCartSnapshotFilter(cart, customerId),
        { $set: { storeId: null, items: [] } },
        { new: true }
      );

      if (!clearedCart) {
        throw new ApiError(
          409,
          "Your cart changed while the order was being placed. Please review your cart and try again."
        );
      }
    } catch (error) {
      if (order && paymentMethod === PAYMENT_METHODS.STRIPE) {
        // Keep the order and its stock reservation for every Stripe failure.
        // A rejection can be retried on the same order, while a timeout may
        // have created a provider session whose response was lost. The stable
        // Stripe idempotency key prevents creating a second session.
        let persistedOrder;
        try {
          persistedOrder = await Order.findOne({
            _id: order._id,
            customerId,
          });
        } catch {
          throw new ApiError(
            503,
            "Stripe checkout could not be verified. Check your customer orders before trying again."
          );
        }

        if (!persistedOrder) {
          throw new ApiError(
            503,
            "GreenBasket could not verify the saved order. Check your customer orders before trying again."
          );
        }

        if (
          (persistedOrder.stripeCheckoutSessionId ||
            persistedOrder.status !== ORDER_STATUSES.PENDING ||
            persistedOrder.paymentStatus !== PAYMENT_STATUSES.UNPAID)
        ) {
          throw new ApiError(
            409,
            "Stripe order state changed during checkout. Check the order before retrying."
          );
        }

        if (isAmbiguousStripeCheckoutFailure(error)) {
          throw new ApiError(
            error?.status === 408 ? 504 : 503,
            "Stripe checkout could not be confirmed. Your order is saved; check your customer orders before trying again."
          );
        }

        throw new ApiError(
          502,
          "Stripe could not create a checkout session. Your order is saved; retry checkout from your customer orders."
        );
      }

      // COD failures can be rolled back because no external payment session
      // exists. Stripe orders above are intentionally retained for recovery.
      if (order) {
        try {
          await Order.deleteOne({ _id: order._id, customerId });
        } catch (rollbackError) {
          console.error(
            "Failed to roll back order after checkout failure:",
            rollbackError?.message || rollbackError
          );
        }
      }
      await restoreDeductedStock(deducted);
      throw error;
    }

    return res.status(201).json({
      success: true,
      message: "Order placed successfully.",
      data: {
        order: serializeOrderForResponse(order, store),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

/**
 * GET /api/orders/my
 * Paginated order history for the authenticated customer only.
 */
export async function getMyOrders(req, res, next) {
  try {
    const customerId = requireCustomerId(req);
    const { page, limit } = parsePagination(getQuery(req));
    const skip = (page - 1) * limit;
    const filter = { customerId };

    const [orders, total] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit),
      Order.countDocuments(filter),
    ]);

    const storeIds = [
      ...new Set(
        (orders || [])
          .map((order) => (order.storeId ? String(order.storeId) : ""))
          .filter(Boolean)
      ),
    ];
    const stores =
      storeIds.length > 0
        ? await Store.find({ _id: { $in: storeIds } })
        : [];
    const storesById = new Map(
      (stores || []).map((store) => [String(store._id), store])
    );

    return res.status(200).json({
      success: true,
      data: {
        orders: (orders || []).map((order) =>
          buildOrderSummary(
            order,
            storesById.get(String(order.storeId)) ?? null
          )
        ),
        pagination: buildPaginationMeta(page, limit, total),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

/**
 * GET /api/orders/my/:id
 * Full details of one order owned by the authenticated customer.
 */
export async function getMyOrderDetails(req, res, next) {
  try {
    const customerId = requireCustomerId(req);
    const orderId = requireObjectId(req.params?.id, "orderId");

    const order = await Order.findOne({ _id: orderId, customerId });
    if (!order) {
      throw new ApiError(404, "Order not found.");
    }

    const store = await Store.findById(String(order.storeId));

    return res.status(200).json({
      success: true,
      data: {
        order: serializeOrderForResponse(order, store),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

/** Return an invoice only for a paid order owned by the authenticated customer. */
export async function getMyPaidOrderInvoice(req, res, next) {
  try {
    const customerId = requireCustomerId(req);
    const orderId = requireObjectId(req.params?.id, "orderId");
    const order = await Order.findOne({ _id: orderId, customerId });
    if (!order) throw new ApiError(404, "Order not found.");
    if (order.paymentStatus !== PAYMENT_STATUSES.PAID || order.status === ORDER_STATUSES.CANCELLED) {
      throw new ApiError(409, "An invoice is available only for a paid, active order.");
    }
    const store = await Store.findById(String(order.storeId));
    const safeOrder = serializeOrderForResponse(order, store);
    const pdf = createInvoicePdf({
      order: safeOrder,
      customer: { name: req.user?.name ?? order.deliveryInfo?.name ?? null, email: req.user?.email ?? null },
    });
    const invoiceSuffix = String(order.orderNumber ?? orderId).replace(/[^a-zA-Z0-9_-]/g, "-");
    return res
      .status(200)
      .set("Content-Type", "application/pdf")
      .set("Content-Disposition", `attachment; filename="GreenBasket-Invoice-${invoiceSuffix}.pdf"`)
      .send(pdf);
  } catch (error) {
    return next(mapOrderError(error));
  }
}

/**
 * POST /api/orders/my/:id/cancel
 * Cancel the authenticated customer's own pending order and restore reserved
 * stock exactly once via an atomic pending -> cancelled transition.
 */
export async function cancelMyOrder(req, res, next) {
  try {
    const customerId = requireCustomerId(req);
    const orderId = requireObjectId(req.params?.id, "orderId");

    const existingOrder = await Order.findOne({
      _id: orderId,
      customerId,
    });
    if (!existingOrder) {
      throw new ApiError(404, "Order not found.");
    }

    if (existingOrder.status !== ORDER_STATUSES.PENDING) {
      const readableStatus = String(existingOrder.status).replace(/_/g, " ");
      throw new ApiError(
        409,
        `Order cannot be cancelled because it is ${readableStatus}.`
      );
    }

    if (
      existingOrder.paymentMethod === PAYMENT_METHODS.STRIPE &&
      existingOrder.paymentStatus === PAYMENT_STATUSES.PAID
    ) {
      throw new ApiError(
        409,
        "A paid Stripe order cannot be cancelled through this endpoint."
      );
    }

    const store = await Store.findById(String(existingOrder.storeId));
    const cancelEntry = {
      status: ORDER_STATUSES.CANCELLED,
      changedAt: new Date(),
      note: "Cancelled by customer.",
    };

    // Only one concurrent request can win this pending -> cancelled transition,
    // which guarantees stock is restored at most once.
    const cancelledOrder = await Order.findOneAndUpdate(
      {
        _id: orderId,
        customerId,
        status: ORDER_STATUSES.PENDING,
        ...(existingOrder.paymentMethod === PAYMENT_METHODS.STRIPE
          ? { paymentStatus: PAYMENT_STATUSES.UNPAID }
          : {}),
      },
      {
        $set: { status: ORDER_STATUSES.CANCELLED },
        $push: { statusHistory: cancelEntry },
      },
      { new: true, runValidators: true }
    );

    if (!cancelledOrder) {
      throw new ApiError(
        409,
        "Order status changed before it could be cancelled. Please refresh and try again."
      );
    }

    await restoreCancelledOrderStockOrRollback(cancelledOrder, {
      orderScopeFilter: { _id: orderId, customerId },
      previousStatus: ORDER_STATUSES.PENDING,
      historyEntry: cancelEntry,
    });

    return res.status(200).json({
      success: true,
      message: "Order cancelled successfully.",
      data: {
        order: serializeOrderForResponse(cancelledOrder, store),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

// ---------------------------------------------------------------------------
// Store manager order endpoints (route-level authenticate + manager guard)
// ---------------------------------------------------------------------------

/**
 * GET /api/orders/store
 * Paginated orders belonging only to the authenticated manager's assigned store.
 */
export async function getStoreOrders(req, res, next) {
  try {
    const store = await resolveManagerStore(req);
    const { page, limit, status } = parseManagerOrderListQuery(getQuery(req));
    const skip = (page - 1) * limit;
    const filter = { storeId: String(store._id) };

    if (status) {
      filter.status = status;
    }

    const [orders, total] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit),
      Order.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        orders: (orders || []).map((order) => buildOrderSummary(order, store)),
        pagination: buildPaginationMeta(page, limit, total),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

/**
 * GET /api/orders/store/:id
 * Full details of one order belonging to the manager's assigned store.
 */
export async function getStoreOrderDetails(req, res, next) {
  try {
    const orderId = requireObjectId(req.params?.id, "orderId");
    const store = await resolveManagerStore(req);

    const order = await Order.findOne({
      _id: orderId,
      storeId: String(store._id),
    });
    if (!order) {
      throw new ApiError(404, "Order not found.");
    }

    return res.status(200).json({
      success: true,
      data: {
        order: serializeOrderForResponse(order, store),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

/**
 * PATCH /api/orders/store/:id/status
 * Apply one validated workflow transition to an order in the manager's store.
 * Only cancellation restores stock, using an atomic source-status guard so
 * repeated or concurrent cancellations restore stock at most once.
 */
export async function updateStoreOrderStatus(req, res, next) {
  try {
    const orderId = requireObjectId(req.params?.id, "orderId");
    const body = getBody(req);

    assertAllowedFields(
      body,
      STATUS_UPDATE_FIELDS,
      "Unexpected field(s) in order status request"
    );
    const nextStatus = validateManagerStatus(body.status);
    const store = await resolveManagerStore(req);
    const storeId = String(store._id);

    const existingOrder = await Order.findOne({ _id: orderId, storeId });
    if (!existingOrder) {
      throw new ApiError(404, "Order not found.");
    }

    const previousStatus = existingOrder.status;
    const allowedNextStatuses =
      MANAGER_ALLOWED_TRANSITIONS[previousStatus] || [];

    if (!allowedNextStatuses.includes(nextStatus)) {
      throw new ApiError(
        409,
        `Invalid status transition from "${previousStatus}" to "${nextStatus}".`
      );
    }

    if (
      existingOrder.paymentMethod === PAYMENT_METHODS.STRIPE &&
      ((existingOrder.paymentStatus !== PAYMENT_STATUSES.PAID &&
        nextStatus !== ORDER_STATUSES.CANCELLED) ||
        (existingOrder.paymentStatus === PAYMENT_STATUSES.PAID &&
          nextStatus === ORDER_STATUSES.CANCELLED))
    ) {
      throw new ApiError(
        409,
        existingOrder.paymentStatus === PAYMENT_STATUSES.PAID
          ? "Paid Stripe orders cannot be cancelled through store status management."
          : "Stripe orders cannot be processed before payment is confirmed."
      );
    }

    const historyEntry = {
      status: nextStatus,
      changedAt: new Date(),
      note: MANAGER_STATUS_NOTES[nextStatus],
    };

    // The source-status filter ensures only one concurrent request can apply a
    // transition (and, for cancellation, trigger stock restoration).
    const updatedOrder = await Order.findOneAndUpdate(
      {
        _id: orderId,
        storeId,
        status: previousStatus,
        ...(existingOrder.paymentMethod === PAYMENT_METHODS.STRIPE
          ? { paymentStatus: existingOrder.paymentStatus }
          : {}),
      },
      {
        $set: { status: nextStatus },
        $push: { statusHistory: historyEntry },
      },
      { new: true, runValidators: true }
    );

    if (!updatedOrder) {
      throw new ApiError(
        409,
        "Order status changed before it could be updated. Please refresh and try again."
      );
    }

    if (nextStatus === ORDER_STATUSES.CANCELLED) {
      await restoreCancelledOrderStockOrRollback(updatedOrder, {
        orderScopeFilter: { _id: orderId, storeId },
        previousStatus,
        historyEntry,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Order status updated successfully.",
      data: {
        order: serializeOrderForResponse(updatedOrder, store),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

// ---------------------------------------------------------------------------
// Admin order monitoring endpoints (route-level authenticate + admin guard)
// ---------------------------------------------------------------------------

/**
 * GET /api/admin/orders
 * Read-only, newest-first order monitoring list across all stores with
 * validated pagination and filters. No records are modified.
 */
export async function getAdminOrders(req, res, next) {
  try {
    const {
      page,
      limit,
      status,
      paymentStatus,
      paymentMethod,
      storeId,
      customerId,
    } = parseAdminOrderListQuery(getQuery(req));
    const skip = (page - 1) * limit;
    const filter = {};

    if (status) {
      filter.status = status;
    }
    if (paymentStatus) {
      filter.paymentStatus = paymentStatus;
    }
    if (paymentMethod) {
      filter.paymentMethod = paymentMethod;
    }
    if (storeId) {
      filter.storeId = storeId;
    }
    if (customerId) {
      filter.customerId = customerId;
    }

    const [orders, total] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit),
      Order.countDocuments(filter),
    ]);

    const orderList = orders || [];
    const storeIds = [
      ...new Set(
        orderList
          .map((order) => (order.storeId ? String(order.storeId) : ""))
          .filter(Boolean)
      ),
    ];
    const customerIds = [
      ...new Set(
        orderList
          .map((order) => (order.customerId ? String(order.customerId) : ""))
          .filter(Boolean)
      ),
    ];

    const [stores, customers] = await Promise.all([
      storeIds.length > 0
        ? Store.find({ _id: { $in: storeIds } })
        : [],
      customerIds.length > 0
        ? User.find({ _id: { $in: customerIds } }, CUSTOMER_SUMMARY_PROJECTION)
        : [],
    ]);

    const storesById = new Map(
      (stores || []).map((store) => [String(store._id), store])
    );
    const customersById = new Map(
      (customers || []).map((customer) => [String(customer._id), customer])
    );

    return res.status(200).json({
      success: true,
      data: {
        orders: orderList.map((order) =>
          buildAdminOrderSummary(
            order,
            storesById.get(String(order.storeId)) ?? null,
            customersById.get(String(order.customerId)) ?? null
          )
        ),
        pagination: buildPaginationMeta(page, limit, total),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}

/**
 * GET /api/admin/orders/:id
 * Read-only full details of one order from any store, enriched with safe
 * Store and Customer summaries. No records are modified.
 */
export async function getAdminOrderDetails(req, res, next) {
  try {
    const orderId = requireObjectId(req.params?.id, "orderId");
    const order = await Order.findById(orderId);
    if (!order) {
      throw new ApiError(404, "Order not found.");
    }

    const [store, customer] = await Promise.all([
      order.storeId ? Store.findById(String(order.storeId)) : null,
      order.customerId
        ? User.findById(String(order.customerId), CUSTOMER_SUMMARY_PROJECTION)
        : null,
    ]);

    return res.status(200).json({
      success: true,
      data: {
        order: serializeAdminOrderDetails(order, store, customer),
      },
    });
  } catch (error) {
    return next(mapOrderError(error));
  }
}
