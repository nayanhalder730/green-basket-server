import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Stripe from "stripe";

import app from "../src/app.js";
import Cart from "../src/models/Cart.js";
import Order, {
  ORDER_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
} from "../src/models/Order.js";
import Product from "../src/models/Product.js";
import Store from "../src/models/Store.js";
import User from "../src/models/User.js";
import {
  createStripeCheckoutSession,
  getCheckoutQuote,
  getMyPaidOrderInvoice,
  getMyOrders,
} from "../src/controllers/orderController.js";
import { getPaymentResult, stripeWebhook } from "../src/controllers/paymentController.js";
import { signAccessToken } from "../src/lib/jwt.js";
import { stripeGateway } from "../src/services/stripeService.js";
import { createInvoicePdf } from "../src/services/invoicePdfService.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const originalDeliveryFee = process.env.DELIVERY_FEE;
const originalStripeEnvironment = {
  secretKey: process.env.STRIPE_SECRET_KEY,
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  currency: process.env.STRIPE_CURRENCY,
  clientUrl: process.env.CLIENT_URL,
};

const originals = {
  orderFindOne: Order.findOne,
  orderFindOneAndUpdate: Order.findOneAndUpdate,
  orderFind: Order.find,
  orderCountDocuments: Order.countDocuments,
  orderCreate: Order.create,
  orderDeleteOne: Order.deleteOne,
  orderUpdateOne: Order.updateOne,
  cartFindOne: Cart.findOne,
  cartFindOneAndUpdate: Cart.findOneAndUpdate,
  productFind: Product.find,
  productFindOneAndUpdate: Product.findOneAndUpdate,
  productUpdateOne: Product.updateOne,
  storeFindById: Store.findById,
  storeFind: Store.find,
  userFindById: User.findById,
};
const originalStripeGateway = { ...stripeGateway };

test.afterEach(() => {
  Order.findOne = originals.orderFindOne;
  Order.findOneAndUpdate = originals.orderFindOneAndUpdate;
  Order.find = originals.orderFind;
  Order.countDocuments = originals.orderCountDocuments;
  Order.create = originals.orderCreate;
  Order.deleteOne = originals.orderDeleteOne;
  Order.updateOne = originals.orderUpdateOne;
  Cart.findOne = originals.cartFindOne;
  Cart.findOneAndUpdate = originals.cartFindOneAndUpdate;
  Product.find = originals.productFind;
  Product.findOneAndUpdate = originals.productFindOneAndUpdate;
  Product.updateOne = originals.productUpdateOne;
  Store.findById = originals.storeFindById;
  Store.find = originals.storeFind;
  User.findById = originals.userFindById;
  Object.assign(stripeGateway, originalStripeGateway);

  if (originalDeliveryFee === undefined) {
    delete process.env.DELIVERY_FEE;
  } else {
    process.env.DELIVERY_FEE = originalDeliveryFee;
  }

  const stripeEnvironmentEntries = [
    ["STRIPE_SECRET_KEY", originalStripeEnvironment.secretKey],
    ["STRIPE_WEBHOOK_SECRET", originalStripeEnvironment.webhookSecret],
    ["STRIPE_CURRENCY", originalStripeEnvironment.currency],
    ["CLIENT_URL", originalStripeEnvironment.clientUrl],
  ];
  for (const [name, value] of stripeEnvironmentEntries) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

// ---------------------------------------------------------------------------
// Test data and helper utilities
//
// All database access in this file is mocked in memory. The HTTP tests use the
// real Express app, route middleware, and controllers over loopback HTTP, but
// they are NOT live MongoDB integration tests.
// ---------------------------------------------------------------------------

const VALID_DELIVERY = Object.freeze({
  name: "Test Customer",
  phone: "+8801712345678",
  address: "12 Market Road, Dhaka",
});

const VALID_BODY = Object.freeze({
  paymentMethod: "cod",
  deliveryInfo: VALID_DELIVERY,
});

function oid() {
  return new mongoose.Types.ObjectId();
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function makeOrderNumber() {
  const date = "20250101";
  const suffix = oid().toHexString().slice(0, 8).toUpperCase();
  return `GB-${date}-${suffix}`;
}

function makeStore(overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new Store({
    _id: oid(),
    name: "Green Basket Fresh",
    slug: `green-basket-${suffix}`,
    description: "Fresh produce and everyday essentials.",
    address: "12 Market Road, Dhaka",
    phone: "+8801712345678",
    email: `store-${suffix}@example.com`,
    managerId: oid(),
    isActive: true,
    ...overrides,
  });
}

function makeProduct(storeId, overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new Product({
    _id: oid(),
    name: "Organic Bananas",
    slug: `organic-bananas-${suffix}`,
    description: "Fresh organic bananas sourced from local farms.",
    price: 120,
    discountPrice: 100,
    category: "fresh fruits",
    brand: "Green Basket",
    images: ["https://example.com/images/bananas.jpg"],
    stock: 10,
    unit: "kg",
    storeId,
    isActive: true,
    isFeatured: false,
    ...overrides,
  });
}

function makeUserDoc(role, overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new User({
    _id: oid(),
    name: "Test User",
    email: `${role}-${suffix}@example.com`,
    authProvider: "local",
    role,
    isActive: true,
    assignedStoreId: null,
    ...overrides,
  });
}

function makeCartDoc({ userId, storeId = null, items = [] }) {
  const doc = new Cart({ userId, storeId, items });
  doc.createdAt = new Date("2025-01-01T00:00:00.000Z");
  doc.updatedAt = new Date("2025-01-01T00:00:00.000Z");
  return doc;
}

function makeOrderItem(productId = oid(), overrides = {}) {
  const base = {
    productId,
    name: "Organic Bananas",
    image: "https://example.com/images/bananas.jpg",
    unit: "kg",
    quantity: 2,
    originalPrice: 120,
    effectiveUnitPrice: 100,
    ...overrides,
  };

  const discountPerUnit =
    overrides.discountPerUnit ?? round2(base.originalPrice - base.effectiveUnitPrice);

  return {
    ...base,
    discountPerUnit,
    discountAmount:
      overrides.discountAmount ?? round2(discountPerUnit * base.quantity),
    lineSubtotal:
      overrides.lineSubtotal ??
      round2(base.effectiveUnitPrice * base.quantity),
  };
}

function computeFinancials(items) {
  let subtotalMinor = 0;
  let discountMinor = 0;

  for (const item of items) {
    subtotalMinor += Math.round(item.originalPrice * 100) * item.quantity;
    discountMinor += Math.round(item.discountPerUnit * 100) * item.quantity;
  }

  return {
    subtotal: subtotalMinor / 100,
    discountAmount: discountMinor / 100,
  };
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function makeOrderDoc(overrides = {}) {
  const items = hasOwn(overrides, "items") ? overrides.items : [makeOrderItem()];
  const financials = computeFinancials(items);
  const deliveryFee = hasOwn(overrides, "deliveryFee")
    ? overrides.deliveryFee
    : 60;
  const status = hasOwn(overrides, "status")
    ? overrides.status
    : ORDER_STATUSES.PENDING;
  const statusHistory = hasOwn(overrides, "statusHistory")
    ? overrides.statusHistory
    : [
        {
          status,
          changedAt: new Date("2025-01-01T00:00:00.000Z"),
          note: "Order placed.",
        },
      ];

  const doc = new Order({
    orderNumber: hasOwn(overrides, "orderNumber")
      ? overrides.orderNumber
      : makeOrderNumber(),
    customerId: hasOwn(overrides, "customerId") ? overrides.customerId : oid(),
    storeId: hasOwn(overrides, "storeId") ? overrides.storeId : oid(),
    items,
    deliveryInfo: hasOwn(overrides, "deliveryInfo")
      ? overrides.deliveryInfo
      : { ...VALID_DELIVERY },
    subtotal: hasOwn(overrides, "subtotal")
      ? overrides.subtotal
      : financials.subtotal,
    discountAmount: hasOwn(overrides, "discountAmount")
      ? overrides.discountAmount
      : financials.discountAmount,
    deliveryFee,
    totalAmount: hasOwn(overrides, "totalAmount")
      ? overrides.totalAmount
      : round2(financials.subtotal - financials.discountAmount + deliveryFee),
    paymentMethod: hasOwn(overrides, "paymentMethod")
      ? overrides.paymentMethod
      : PAYMENT_METHODS.COD,
    paymentStatus: hasOwn(overrides, "paymentStatus")
      ? overrides.paymentStatus
      : PAYMENT_STATUSES.UNPAID,
    transactionId: hasOwn(overrides, "transactionId")
      ? overrides.transactionId
      : null,
    paidAt: hasOwn(overrides, "paidAt") ? overrides.paidAt : null,
    status,
    statusHistory,
  });

  const createdAt = hasOwn(overrides, "createdAt")
    ? overrides.createdAt
    : new Date("2025-01-01T00:00:00.000Z");
  doc.createdAt = createdAt;
  doc.updatedAt = createdAt;
  return doc;
}

async function validateOrderDocument(doc) {
  try {
    await doc.validate();
    return null;
  } catch (error) {
    return error;
  }
}

function hasPathError(error, path) {
  if (!error?.errors) return false;
  return Object.keys(error.errors).some(
    (key) => key === path || key.startsWith(`${path}.`)
  );
}

function duplicateKeyError(field = "orderNumber") {
  const error = new Error(
    `E11000 duplicate key error collection: greenbasket.orders index: ${field}_1 dup key`
  );
  error.code = 11000;
  error.keyPattern = { [field]: 1 };
  error.keyValue = { [field]: "duplicate" };
  return error;
}

// ---------------------------------------------------------------------------
// In-memory Mongoose model mocks
// ---------------------------------------------------------------------------

function matchesOrderFilter(doc, filter = {}) {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === "_id") {
      if (String(doc._id) !== String(expected)) return false;
      continue;
    }
    if (key === "customerId") {
      if (String(doc.customerId) !== String(expected)) return false;
      continue;
    }
    if (key === "storeId") {
      if (String(doc.storeId) !== String(expected)) return false;
      continue;
    }
    if (key === "status") {
      if (doc.status !== expected) return false;
      continue;
    }
    if (
      [
        "paymentMethod",
        "paymentStatus",
        "stripeCheckoutKey",
        "stripeCheckoutSessionId",
        "stripeCartId",
      ].includes(key)
    ) {
      if (expected && typeof expected === "object" && "$ne" in expected) {
        if (doc[key] === expected.$ne) return false;
      } else if (String(doc[key] ?? "") !== String(expected ?? "")) {
        return false;
      }
      continue;
    }
    if (key === "orderNumber") {
      if (doc.orderNumber !== expected) return false;
      continue;
    }
    throw new Error(`Unsupported order filter key: ${key}`);
  }
  return true;
}

function applyOrderUpdate(doc, update = {}) {
  if (update.$set) {
    for (const [key, value] of Object.entries(update.$set)) {
      doc.set(key, value);
    }
  }

  if (update.$push) {
    for (const [key, value] of Object.entries(update.$push)) {
      if (key !== "statusHistory") {
        throw new Error(`Unsupported order $push key: ${key}`);
      }
      doc.statusHistory.push(value);
    }
  }

  if (update.$pull) {
    for (const [key, condition] of Object.entries(update.$pull)) {
      if (key !== "statusHistory") {
        throw new Error(`Unsupported order $pull key: ${key}`);
      }
      const remaining = doc.statusHistory
        .filter((entry) => {
          if (
            condition.status !== undefined &&
            entry.status !== condition.status
          ) {
            return true;
          }
          if (condition.changedAt !== undefined) {
            return (
              new Date(entry.changedAt).getTime() !==
              new Date(condition.changedAt).getTime()
            );
          }
          return false;
        })
        .map((entry) => ({
          status: entry.status,
          changedAt: entry.changedAt,
          note: entry.note,
        }));
      doc.set("statusHistory", remaining);
    }
  }

  doc.updatedAt = new Date();
}

function installOrderMock(initialOrders = [], options = {}) {
  const orders = [...initialOrders];
  const calls = {
    findOne: [],
    findOneAndUpdate: [],
    find: [],
    countDocuments: [],
    create: [],
    deleteOne: [],
    updateOne: [],
  };

  Order.findOne = async (filter = {}) => {
    calls.findOne.push(filter);
    if (options.beforeFindOne) await options.beforeFindOne(filter);
    return orders.find((doc) => matchesOrderFilter(doc, filter)) ?? null;
  };

  Order.findOneAndUpdate = async (filter = {}, update = {}, updateOptions = {}) => {
    calls.findOneAndUpdate.push({ filter, update, options: updateOptions });
    if (options.beforeFindOneAndUpdate) {
      await options.beforeFindOneAndUpdate({ filter, update, calls });
    }
    const doc = orders.find((candidate) => matchesOrderFilter(candidate, filter));
    if (!doc) return null;
    applyOrderUpdate(doc, update);
    return doc;
  };

  Order.find = (filter = {}) => {
    calls.find.push(filter);
    const results = orders.filter((doc) => matchesOrderFilter(doc, filter));
    let sortSpec = null;
    let skipCount = 0;
    let limitCount = null;

    const query = {
      sort(spec) {
        sortSpec = spec;
        return query;
      },
      skip(count) {
        skipCount = count;
        return query;
      },
      limit(count) {
        limitCount = count;
        return query;
      },
      then(onFulfilled, onRejected) {
        try {
          let output = [...results];
          if (sortSpec) {
            const entries = Object.entries(sortSpec);
            output.sort((a, b) => {
              for (const [key, direction] of entries) {
                const rawA = key === "_id" ? String(a[key]) : a[key];
                const rawB = key === "_id" ? String(b[key]) : b[key];
                const valueA = rawA instanceof Date ? rawA.getTime() : rawA;
                const valueB = rawB instanceof Date ? rawB.getTime() : rawB;
                if (valueA < valueB) return -1 * direction;
                if (valueA > valueB) return 1 * direction;
              }
              return 0;
            });
          }
          if (skipCount) output = output.slice(skipCount);
          if (limitCount !== null) output = output.slice(0, limitCount);
          return Promise.resolve(output).then(onFulfilled, onRejected);
        } catch (error) {
          return Promise.reject(error).then(onFulfilled, onRejected);
        }
      },
    };

    return query;
  };

  Order.countDocuments = async (filter = {}) => {
    calls.countDocuments.push(filter);
    return orders.filter((doc) => matchesOrderFilter(doc, filter)).length;
  };

  Order.create = async (payload) => {
    calls.create.push(payload);
    if (options.beforeCreate) await options.beforeCreate(payload);
    const doc = new Order(payload);
    await doc.validate();
    if (orders.some((order) => order.orderNumber === doc.orderNumber)) {
      throw duplicateKeyError("orderNumber");
    }
    if (
      doc.stripeCheckoutKey &&
      orders.some(
        (order) =>
          order.stripeCheckoutKey === doc.stripeCheckoutKey &&
          order.paymentMethod === PAYMENT_METHODS.STRIPE &&
          order.paymentStatus === PAYMENT_STATUSES.UNPAID &&
          order.status === ORDER_STATUSES.PENDING
      )
    ) {
      const error = duplicateKeyError("stripeCheckoutKey");
      error.keyPattern = { stripeCheckoutKey: 1 };
      throw error;
    }
    doc.createdAt = new Date();
    doc.updatedAt = new Date();
    orders.push(doc);
    return doc;
  };

  Order.deleteOne = async (filter = {}) => {
    calls.deleteOne.push(filter);
    const index = orders.findIndex((doc) => matchesOrderFilter(doc, filter));
    if (index === -1) return { deletedCount: 0 };
    orders.splice(index, 1);
    return { deletedCount: 1 };
  };

  Order.updateOne = async (filter = {}, update = {}) => {
    calls.updateOne.push({ filter, update });
    const doc = orders.find((candidate) => matchesOrderFilter(candidate, filter));
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    applyOrderUpdate(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  };

  return { orders, calls };
}

function matchesCartFilter(doc, filter = {}) {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === "_id") {
      if (String(doc._id) !== String(expected)) return false;
      continue;
    }
    if (key === "userId") {
      if (String(doc.userId) !== String(expected)) return false;
      continue;
    }
    if (key === "storeId") {
      if (!doc.storeId || String(doc.storeId) !== String(expected)) return false;
      continue;
    }
    if (key === "items") {
      if (expected && typeof expected === "object" && "$size" in expected) {
        if (doc.items.length !== expected.$size) return false;
        continue;
      }
      if (expected && typeof expected === "object" && "$elemMatch" in expected) {
        const condition = expected.$elemMatch;
        const found = doc.items.some((item) => {
          if (
            condition.productId !== undefined &&
            String(item.productId) !== String(condition.productId)
          ) {
            return false;
          }
          if (
            condition.quantity !== undefined &&
            Number(item.quantity) !== Number(condition.quantity)
          ) {
            return false;
          }
          return true;
        });
        if (!found) return false;
        continue;
      }
      throw new Error(`Unsupported cart items filter: ${JSON.stringify(expected)}`);
    }
    if (key === "$and") {
      if (![...expected].every((subFilter) => matchesCartFilter(doc, subFilter))) {
        return false;
      }
      continue;
    }
    throw new Error(`Unsupported cart filter key: ${key}`);
  }
  return true;
}

function installCartMock(initialCarts = []) {
  const carts = [...initialCarts];
  const calls = { findOne: [], findOneAndUpdate: [] };

  Cart.findOne = async (filter = {}) => {
    calls.findOne.push(filter);
    return carts.find((doc) => matchesCartFilter(doc, filter)) ?? null;
  };

  Cart.findOneAndUpdate = async (filter = {}, update = {}, options = {}) => {
    calls.findOneAndUpdate.push({ filter, update, options });
    const doc = carts.find((candidate) => matchesCartFilter(candidate, filter));
    if (!doc) return null;
    if (update.$set?.storeId !== undefined) {
      doc.set("storeId", update.$set.storeId);
    }
    if (Array.isArray(update.$set?.items)) {
      doc.set(
        "items",
        update.$set.items.map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
        }))
      );
    }
    doc.updatedAt = new Date();
    return doc;
  };

  return { carts, calls };
}

function installStoreMock(stores = []) {
  const byId = new Map(stores.map((store) => [String(store._id), store]));
  const calls = { findById: [], find: [] };

  Store.findById = async (id) => {
    calls.findById.push(String(id));
    return byId.get(String(id)) ?? null;
  };

  Store.find = async (filter = {}) => {
    calls.find.push(filter);
    const ids = filter?._id?.$in;
    if (!Array.isArray(ids)) {
      throw new Error(`Unsupported store filter: ${JSON.stringify(filter)}`);
    }
    const wanted = new Set(ids.map(String));
    return stores.filter((store) => wanted.has(String(store._id)));
  };

  return calls;
}

function installProductMock(products = []) {
  const byId = new Map(products.map((product) => [String(product._id), product]));
  const calls = { find: [], findOneAndUpdate: [], updateOne: [] };

  Product.find = async (filter = {}) => {
    calls.find.push(filter);
    const ids = filter?._id?.$in;
    if (!Array.isArray(ids)) {
      throw new Error(`Unsupported product filter: ${JSON.stringify(filter)}`);
    }
    const wanted = new Set(ids.map(String));
    return products.filter((product) => wanted.has(String(product._id)));
  };

  Product.findOneAndUpdate = async (filter = {}, update = {}, options = {}) => {
    calls.findOneAndUpdate.push({ filter, update, options });
    const product = byId.get(String(filter._id));
    if (!product) return null;
    if (
      filter.isActive !== undefined &&
      product.isActive !== filter.isActive
    ) {
      return null;
    }
    if (
      filter.storeId !== undefined &&
      (!product.storeId || String(product.storeId) !== String(filter.storeId))
    ) {
      return null;
    }
    if (
      typeof filter.stock?.$gte === "number" &&
      product.stock < filter.stock.$gte
    ) {
      return null;
    }
    const increment = update.$inc?.stock;
    if (typeof increment !== "number") {
      throw new Error("Mock: unsupported product findOneAndUpdate");
    }
    const nextStock = product.stock + increment;
    if (nextStock < 0) {
      throw new Error("Mock: stock would become negative");
    }
    product.stock = nextStock;
    return product;
  };

  Product.updateOne = async (filter = {}, update = {}) => {
    calls.updateOne.push({ filter, update });
    const product = byId.get(String(filter._id));
    if (!product) return { matchedCount: 0, modifiedCount: 0 };
    const increment = update.$inc?.stock;
    if (typeof increment !== "number") {
      throw new Error("Mock: unsupported product updateOne");
    }
    product.stock += increment;
    return { matchedCount: 1, modifiedCount: 1 };
  };

  return { products, calls };
}

function installUserMock(users) {
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const calls = [];

  User.findById = async (id) => {
    calls.push(String(id));
    return byId.get(String(id)) ?? null;
  };

  return calls;
}

// ---------------------------------------------------------------------------
// HTTP test harness
// ---------------------------------------------------------------------------

function createRes() {
  return {
    statusCode: 0,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    headers: {},
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function invoke(handler, req) {
  const res = createRes();
  let nextError;
  await handler(req, res, (error) => {
    nextError = error;
  });
  return { res, nextError };
}

async function startTestServer(t) {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });

  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  return `http://127.0.0.1:${server.address().port}`;
}

function createHttpClient(baseUrl) {
  return (path, { method = "GET", token, body } = {}) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(token ? { Cookie: `gb_access_token=${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

async function setupCheckoutFixture({
  customer,
  store = makeStore(),
  productOverrides = [],
  cartItems,
  cartQuantities,
} = {}) {
  const buyer = customer ?? makeUserDoc("customer");
  const activeStore = store;
  const products =
    productOverrides.length > 0
      ? productOverrides.map((overrides) =>
          makeProduct(activeStore._id, overrides)
        )
      : [makeProduct(activeStore._id)];

  const items =
    cartItems ??
    products.map((product, index) => ({
      productId: product._id,
      quantity: cartQuantities?.[index] ?? 1,
    }));

  const cart = makeCartDoc({
    userId: buyer._id,
    storeId: activeStore._id,
    items,
  });

  const orderMock = installOrderMock([]);
  const cartMock = installCartMock([cart]);
  const productMock = installProductMock(products);
  const storeCalls = installStoreMock([activeStore]);
  installUserMock([buyer]);

  return {
    customer: buyer,
    store: activeStore,
    products,
    cart,
    orderMock,
    cartMock,
    productMock,
    storeCalls,
  };
}

function configureStripeTest() {
  process.env.STRIPE_SECRET_KEY = "sk_test_greenbasket";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_greenbasket";
  process.env.STRIPE_CURRENCY = "usd";
  process.env.CLIENT_URL = "http://localhost:3000";

  const calls = {
    createCheckoutSession: [],
    retrieveCheckoutSession: [],
    constructWebhookEvent: [],
    createRefund: [],
  };
  const sessions = new Map();

  stripeGateway.createCheckoutSession = async (params, options) => {
    calls.createCheckoutSession.push({ params, options });
    const amountTotal = params.line_items.reduce(
      (total, item) =>
        total + item.price_data.unit_amount * item.quantity,
      0
    );
    const session = {
      id: `cs_test_${oid().toHexString()}`,
      url: "https://checkout.stripe.test/session",
      status: "open",
      payment_status: "unpaid",
      mode: params.mode,
      client_reference_id: params.client_reference_id,
      metadata: params.metadata,
      amount_total: amountTotal,
      currency: params.line_items[0].price_data.currency,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    };
    sessions.set(session.id, session);
    return session;
  };

  stripeGateway.retrieveCheckoutSession = async (sessionId) => {
    calls.retrieveCheckoutSession.push(sessionId);
    return sessions.get(sessionId) ?? null;
  };

  stripeGateway.constructWebhookEvent = (rawBody, signature) => {
    calls.constructWebhookEvent.push({ rawBody, signature });
    if (!Buffer.isBuffer(rawBody) || signature !== "test-signature") {
      throw new Error("Invalid signature.");
    }
    return JSON.parse(rawBody.toString("utf8"));
  };

  stripeGateway.createRefund = async (params, options) => {
    calls.createRefund.push({ params, options });
    return {
      id: `re_test_${oid().toHexString()}`,
      status: "succeeded",
    };
  };

  return { calls, sessions };
}

test("Stripe SDK verifies webhooks against the exact raw payload and signing secret", () => {
  process.env.STRIPE_SECRET_KEY = "sk_test_webhook";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_webhook_test";
  process.env.STRIPE_CURRENCY = "usd";
  process.env.CLIENT_URL = "http://localhost:3000";
  stripeGateway.constructWebhookEvent =
    originalStripeGateway.constructWebhookEvent;

  const payload = JSON.stringify({
    id: `evt_${oid().toHexString()}`,
    type: "checkout.session.completed",
    data: { object: { id: "cs_test_signature" } },
  });
  const signer = new Stripe("sk_test_signature");
  const signature = signer.webhooks.generateTestHeaderString({
    payload,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  });

  const event = stripeGateway.constructWebhookEvent(
    Buffer.from(payload),
    signature
  );
  assert.equal(event.type, "checkout.session.completed");
  assert.throws(
    () =>
      stripeGateway.constructWebhookEvent(
        Buffer.from(`${payload} `),
        signature
      ),
    /Invalid Stripe webhook signature/
  );
});

// ---------------------------------------------------------------------------
// Order model
// ---------------------------------------------------------------------------

test("Order schema defines refs, snapshots, defaults, timestamps, and non-duplicate indexes", () => {
  const schema = Order.schema;

  assert.equal(schema.path("orderNumber").options.unique, true);
  assert.equal(schema.path("orderNumber").options.required[0], true);

  assert.equal(schema.path("customerId").instance, "ObjectId");
  assert.equal(schema.path("customerId").options.ref, "User");
  assert.equal(schema.path("customerId").options.required[0], true);

  assert.equal(schema.path("storeId").instance, "ObjectId");
  assert.equal(schema.path("storeId").options.ref, "Store");
  assert.equal(schema.path("storeId").options.required[0], true);

  const itemsPath = schema.path("items");
  const itemSchema = itemsPath.schema;
  assert.equal(itemSchema.path("productId").options.ref, "Product");
  assert.equal(itemSchema.path("productId").options.required[0], true);
  for (const field of [
    "name",
    "image",
    "unit",
    "quantity",
    "originalPrice",
    "effectiveUnitPrice",
    "discountPerUnit",
    "discountAmount",
    "lineSubtotal",
  ]) {
    assert.ok(itemSchema.path(field), `missing item snapshot field ${field}`);
  }
  assert.equal(itemSchema.path("_id"), undefined);

  const deliverySchema = schema.path("deliveryInfo").schema;
  for (const field of ["name", "phone", "address"]) {
    assert.equal(deliverySchema.path(field).options.required[0], true);
    assert.ok(
      deliverySchema.path(field).options.maxlength,
      `delivery field ${field} should have a maximum length`
    );
  }

  for (const field of [
    "subtotal",
    "discountAmount",
    "deliveryFee",
    "totalAmount",
    "paymentMethod",
    "paymentStatus",
    "transactionId",
    "stripeCheckoutKey",
    "stripeCheckoutSessionId",
    "stripeCartId",
    "currency",
    "stripeRefundId",
    "refundedAt",
    "paidAt",
    "status",
    "statusHistory",
  ]) {
    assert.ok(schema.path(field), `missing order field ${field}`);
  }

  assert.equal(schema.path("paymentMethod").options.default, "cod");
  assert.equal(schema.path("paymentStatus").options.default, "unpaid");
  assert.equal(schema.path("status").options.default, "pending");
  assert.equal(schema.path("transactionId").options.default, null);
  assert.equal(schema.path("stripeCheckoutSessionId").options.default, null);
  assert.equal(schema.path("stripeCartId").options.default, null);
  assert.equal(schema.path("paidAt").options.default, null);
  assert.equal(schema.path("discountAmount").options.default, 0);
  assert.equal(schema.path("deliveryFee").options.default, 0);
  assert.equal(schema.options.timestamps, true);

  const historySchema = schema.path("statusHistory").schema;
  assert.ok(historySchema.path("status"));
  assert.ok(historySchema.path("changedAt"));
  assert.ok(historySchema.path("note"));

  assert.deepEqual(
    [...schema.path("status").enumValues].sort(),
    [...Object.values(ORDER_STATUSES)].sort()
  );
  assert.deepEqual(
    [...schema.path("paymentMethod").enumValues].sort(),
    [...Object.values(PAYMENT_METHODS)].sort()
  );
  assert.deepEqual(
    [...schema.path("paymentStatus").enumValues].sort(),
    [...Object.values(PAYMENT_STATUSES)].sort()
  );

  const indexes = schema.indexes();
  assert.ok(
    indexes.some(
      ([keys, options]) => keys.orderNumber === 1 && options.unique === true
    ),
    "expected unique orderNumber index"
  );
  assert.ok(
    indexes.some(
      ([keys]) => keys.customerId === 1 && keys.createdAt === -1
    ),
    "expected customerId/createdAt index"
  );
  assert.ok(
    indexes.some(
      ([keys]) =>
        keys.storeId === 1 && keys.status === 1 && keys.createdAt === -1
    ),
    "expected storeId/status/createdAt index"
  );
  assert.ok(
    indexes.some(
      ([keys, options]) =>
        keys.stripeCheckoutKey === 1 &&
        options.unique === true &&
        options.partialFilterExpression?.paymentMethod ===
          PAYMENT_METHODS.STRIPE
    ),
    "expected unique active Stripe checkout key"
  );
  assert.ok(
    !indexes.some(([keys]) => Object.keys(keys).length === 1 && keys.storeId === 1),
    "should not add a redundant storeId-only index"
  );
  assert.ok(
    !indexes.some(([keys]) => Object.keys(keys).length === 1 && keys.customerId === 1),
    "should not add a redundant customerId-only index"
  );
});

test("Order model requires core fields and validates references and order number format", async () => {
  const missing = await validateOrderDocument(new Order({}));
  for (const path of [
    "orderNumber",
    "customerId",
    "storeId",
    "items",
    "deliveryInfo",
    "subtotal",
    "totalAmount",
  ]) {
    assert.ok(hasPathError(missing, path), `expected required error for ${path}`);
  }

  const badRefs = await validateOrderDocument(
    makeOrderDoc({ customerId: "bad", storeId: "bad" })
  );
  assert.ok(hasPathError(badRefs, "customerId"));
  assert.ok(hasPathError(badRefs, "storeId"));

  const badOrderNumber = await validateOrderDocument(
    makeOrderDoc({ orderNumber: "ORDER-123" })
  );
  assert.ok(hasPathError(badOrderNumber, "orderNumber"));

  const valid = makeOrderDoc();
  assert.equal(await validateOrderDocument(valid), null);
  assert.equal(valid.status, "pending");
  assert.equal(valid.paymentMethod, "cod");
  assert.equal(valid.paymentStatus, "unpaid");
  assert.equal(valid.transactionId, null);
  assert.equal(valid.paidAt, null);
  assert.equal(valid.statusHistory.length, 1);
  assert.equal(valid.statusHistory[0].status, "pending");
});

test("Order model validates status, payment method/status, and status history", async () => {
  const invalidStatus = await validateOrderDocument(
    makeOrderDoc({ status: "shipped" })
  );
  assert.ok(hasPathError(invalidStatus, "status"));

  const invalidMethod = await validateOrderDocument(
    makeOrderDoc({ paymentMethod: "paypal" })
  );
  assert.ok(hasPathError(invalidMethod, "paymentMethod"));

  const invalidPaymentStatus = await validateOrderDocument(
    makeOrderDoc({ paymentStatus: "pending" })
  );
  assert.ok(hasPathError(invalidPaymentStatus, "paymentStatus"));

  const mismatchedHistory = await validateOrderDocument(
    makeOrderDoc({
      status: "confirmed",
      statusHistory: [
        {
          status: "pending",
          changedAt: new Date("2025-01-01T00:00:00.000Z"),
          note: "Order placed.",
        },
      ],
    })
  );
  assert.ok(hasPathError(mismatchedHistory, "statusHistory"));

  const badHistoryStatus = await validateOrderDocument(
    makeOrderDoc({
      status: "pending",
      statusHistory: [
        {
          status: "unknown",
          changedAt: new Date("2025-01-01T00:00:00.000Z"),
        },
      ],
    })
  );
  assert.ok(hasPathError(badHistoryStatus, "statusHistory"));

  const rawWithoutHistory = new Order({
    orderNumber: makeOrderNumber(),
    customerId: oid(),
    storeId: oid(),
    items: [makeOrderItem()],
    deliveryInfo: { ...VALID_DELIVERY },
    subtotal: 240,
    discountAmount: 40,
    deliveryFee: 60,
    totalAmount: 260,
  });
  assert.equal(await validateOrderDocument(rawWithoutHistory), null);
  assert.equal(rawWithoutHistory.status, "pending");
  assert.equal(rawWithoutHistory.statusHistory.length, 1);
  assert.equal(rawWithoutHistory.statusHistory[0].status, "pending");

  const paidOrder = makeOrderDoc({
    paymentStatus: "paid",
    transactionId: "tx_12345",
    paidAt: new Date("2025-01-02T00:00:00.000Z"),
  });
  assert.equal(await validateOrderDocument(paidOrder), null);
  assert.equal(paidOrder.transactionId, "tx_12345");
  assert.equal(paidOrder.paidAt.toISOString(), "2025-01-02T00:00:00.000Z");
});

test("Order model validates delivery info, item snapshots, and financial consistency", async () => {
  for (const [label, deliveryInfo] of [
    ["short name", { ...VALID_DELIVERY, name: "A" }],
    ["long name", { ...VALID_DELIVERY, name: "A".repeat(81) }],
    ["missing phone", { name: "Test Customer", address: "12 Market Road" }],
    ["bad phone", { ...VALID_DELIVERY, phone: "phone" }],
    ["short address", { ...VALID_DELIVERY, address: "abc" }],
    ["long address", { ...VALID_DELIVERY, address: "A".repeat(301) }],
  ]) {
    const error = await validateOrderDocument(
      makeOrderDoc({ deliveryInfo })
    );
    assert.ok(
      hasPathError(error, "deliveryInfo"),
      `expected deliveryInfo validation error for ${label}`
    );
  }

  const zeroQuantity = await validateOrderDocument(
    makeOrderDoc({
      items: [makeOrderItem(oid(), { quantity: 0 })],
    })
  );
  assert.ok(hasPathError(zeroQuantity, "items"));

  const fractionalQuantity = await validateOrderDocument(
    makeOrderDoc({
      items: [makeOrderItem(oid(), { quantity: 1.5 })],
    })
  );
  assert.ok(hasPathError(fractionalQuantity, "items"));

  const badLineTotal = await validateOrderDocument(
    makeOrderDoc({
      items: [makeOrderItem(oid(), { lineSubtotal: 999 })],
    })
  );
  assert.ok(hasPathError(badLineTotal, "items"));

  const badSubtotal = await validateOrderDocument(
    makeOrderDoc({ subtotal: 999 })
  );
  assert.ok(hasPathError(badSubtotal, "totalAmount"));

  const badDiscount = await validateOrderDocument(
    makeOrderDoc({ discountAmount: -1 })
  );
  assert.ok(hasPathError(badDiscount, "discountAmount"));

  const badTotal = await validateOrderDocument(
    makeOrderDoc({ totalAmount: 1 })
  );
  assert.ok(hasPathError(badTotal, "totalAmount"));

  const validOrder = makeOrderDoc({
    items: [
      makeOrderItem(oid(), {
        name: "Organic Bananas",
        originalPrice: 120,
        effectiveUnitPrice: 100,
        quantity: 2,
      }),
      makeOrderItem(oid(), {
        name: "Fresh Milk",
        originalPrice: 50,
        effectiveUnitPrice: 50,
        quantity: 3,
      }),
    ],
  });
  assert.equal(await validateOrderDocument(validOrder), null);
});

test("Order public JSON exposes snapshots and status history without internal fields", () => {
  const productId = oid();
  const order = makeOrderDoc({
    items: [
      makeOrderItem(productId, {
        name: "Historical Apples",
        image: "https://example.com/images/apples.jpg",
        unit: "box",
        quantity: 3,
        originalPrice: 100,
        effectiveUnitPrice: 80,
      }),
    ],
    status: "confirmed",
    statusHistory: [
      {
        status: "pending",
        changedAt: new Date("2025-01-01T00:00:00.000Z"),
        note: "Order placed.",
      },
      {
        status: "confirmed",
        changedAt: new Date("2025-01-01T01:00:00.000Z"),
        note: "Confirmed by store.",
      },
    ],
  });
  order.stripeCheckoutKey = "a".repeat(64);
  order.stripeCheckoutSessionId = "cs_test_private";
  order.stripeCartId = oid();
  order.stripeRefundId = "re_test_private";

  const json = order.toPublicJSON();
  assert.equal(json.orderNumber, order.orderNumber);
  assert.equal(json.customerId, String(order.customerId));
  assert.equal(json.storeId, String(order.storeId));
  assert.equal(json.items.length, 1);
  assert.equal(json.items[0].productId, String(productId));
  assert.equal(json.items[0].name, "Historical Apples");
  assert.equal(json.items[0].image, "https://example.com/images/apples.jpg");
  assert.equal(json.items[0].unit, "box");
  assert.equal(json.items[0].quantity, 3);
  assert.equal(json.items[0].originalPrice, 100);
  assert.equal(json.items[0].effectiveUnitPrice, 80);
  assert.equal(json.items[0].discountPerUnit, 20);
  assert.equal(json.items[0].discountAmount, 60);
  assert.equal(json.items[0].lineSubtotal, 240);
  assert.deepEqual(json.deliveryInfo, { ...VALID_DELIVERY });
  assert.equal(json.subtotal, 300);
  assert.equal(json.discountAmount, 60);
  assert.equal(json.deliveryFee, 60);
  assert.equal(json.totalAmount, 300);
  assert.equal(json.paymentMethod, "cod");
  assert.equal(json.paymentStatus, "unpaid");
  assert.equal(json.transactionId, null);
  assert.equal(json.paidAt, null);
  assert.equal(json.stripeCheckoutKey, undefined);
  assert.equal(json.stripeCheckoutSessionId, undefined);
  assert.equal(json.stripeCartId, undefined);
  assert.equal(json.stripeRefundId, undefined);
  assert.equal(json.status, "confirmed");
  assert.equal(json.statusHistory.length, 2);
  assert.equal(json.statusHistory[1].status, "confirmed");
  assert.equal(json.statusHistory[1].note, "Confirmed by store.");

  const serialized = JSON.parse(JSON.stringify(order));
  assert.equal(serialized.__v, undefined);
  assert.equal(serialized.stripeCheckoutKey, undefined);
  assert.equal(serialized.items[0]._id, undefined);
  assert.equal(serialized.items[0].name, "Historical Apples");
});

// ---------------------------------------------------------------------------
// Authentication and authorization
// ---------------------------------------------------------------------------

test("HTTP order endpoints reject unauthenticated, wrong-role, and inactive accounts", async (t) => {
  const customer = makeUserDoc("customer");
  const manager = makeUserDoc("store_manager");
  const admin = makeUserDoc("admin");
  const inactiveCustomer = makeUserDoc("customer", { isActive: false });

  installUserMock([customer, manager, admin, inactiveCustomer]);

  const call = createHttpClient(await startTestServer(t));
  const endpoints = [
    ["POST", "/api/orders", VALID_BODY],
    ["GET", "/api/orders/my", undefined],
    ["GET", `/api/orders/my/${oid()}`, undefined],
    ["POST", `/api/orders/my/${oid()}/cancel`, undefined],
  ];

  for (const [method, path, body] of endpoints) {
    const anonymous = await call(path, { method, body });
    assert.equal(anonymous.status, 401, `${method} ${path} should require auth`);
    assert.equal((await anonymous.json()).success, false);

    const managerResponse = await call(path, {
      method,
      token: signAccessToken(manager),
      body,
    });
    assert.equal(
      managerResponse.status,
      403,
      `${method} ${path} should reject store managers`
    );

    const adminResponse = await call(path, {
      method,
      token: signAccessToken(admin),
      body,
    });
    assert.equal(
      adminResponse.status,
      403,
      `${method} ${path} should reject admins`
    );

    const inactiveResponse = await call(path, {
      method,
      token: signAccessToken(inactiveCustomer),
      body,
    });
    assert.equal(
      inactiveResponse.status,
      403,
      `${method} ${path} should reject inactive customers`
    );
  }
});

// ---------------------------------------------------------------------------
// Order creation
// ---------------------------------------------------------------------------

test("HTTP COD order creation snapshots items, calculates totals, deducts stock, and clears cart last", async (t) => {
  delete process.env.DELIVERY_FEE;

  const customer = makeUserDoc("customer");
  const store = makeStore();
  const productOne = makeProduct(store._id, {
    name: "Organic Bananas",
    price: 120,
    discountPrice: 100,
    images: ["https://example.com/images/bananas.jpg"],
    unit: "kg",
    stock: 10,
  });
  const productTwo = makeProduct(store._id, {
    name: "Fresh Milk",
    price: 50,
    discountPrice: null,
    images: [],
    unit: "litre",
    stock: 5,
  });
  const cart = makeCartDoc({
    userId: customer._id,
    storeId: store._id,
    items: [
      { productId: productOne._id, quantity: 2 },
      { productId: productTwo._id, quantity: 3 },
    ],
  });

  const orderMock = installOrderMock([]);
  const cartMock = installCartMock([cart]);
  const productMock = installProductMock([productOne, productTwo]);
  installStoreMock([store]);
  installUserMock([customer]);

  const events = [];
  const baseDeduct = Product.findOneAndUpdate;
  Product.findOneAndUpdate = async (...args) => {
    events.push("deduct");
    return baseDeduct(...args);
  };
  const baseCreate = Order.create;
  Order.create = async (...args) => {
    events.push("create-order");
    return baseCreate(...args);
  };
  const baseClear = Cart.findOneAndUpdate;
  Cart.findOneAndUpdate = async (...args) => {
    events.push("clear-cart");
    return baseClear(...args);
  };

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const response = await call("/api/orders", {
    method: "POST",
    token,
    body: {
      paymentMethod: "cod",
      deliveryInfo: { ...VALID_DELIVERY },
    },
  });
  assert.equal(response.status, 201);

  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.message, "Order placed successfully.");
  const order = body.data.order;

  assert.match(order.orderNumber, /^GB-\d{8}-[A-F0-9]{8}$/);
  assert.equal(order.customerId, String(customer._id));
  assert.equal(order.storeId, String(store._id));
  assert.equal(order.status, "pending");
  assert.equal(order.paymentMethod, "cod");
  assert.equal(order.paymentStatus, "unpaid");
  assert.equal(order.transactionId, null);
  assert.equal(order.paidAt, null);
  assert.deepEqual(order.deliveryInfo, { ...VALID_DELIVERY });
  assert.equal(order.store.id, String(store._id));
  assert.equal(order.store.name, store.name);

  assert.equal(order.items.length, 2);
  assert.equal(order.items[0].productId, String(productOne._id));
  assert.equal(order.items[0].name, "Organic Bananas");
  assert.equal(order.items[0].image, "https://example.com/images/bananas.jpg");
  assert.equal(order.items[0].unit, "kg");
  assert.equal(order.items[0].quantity, 2);
  assert.equal(order.items[0].originalPrice, 120);
  assert.equal(order.items[0].effectiveUnitPrice, 100);
  assert.equal(order.items[0].discountPerUnit, 20);
  assert.equal(order.items[0].discountAmount, 40);
  assert.equal(order.items[0].lineSubtotal, 200);

  assert.equal(order.items[1].productId, String(productTwo._id));
  assert.equal(order.items[1].name, "Fresh Milk");
  assert.equal(order.items[1].image, null);
  assert.equal(order.items[1].unit, "litre");
  assert.equal(order.items[1].quantity, 3);
  assert.equal(order.items[1].originalPrice, 50);
  assert.equal(order.items[1].effectiveUnitPrice, 50);
  assert.equal(order.items[1].discountPerUnit, 0);
  assert.equal(order.items[1].discountAmount, 0);
  assert.equal(order.items[1].lineSubtotal, 150);

  assert.equal(order.subtotal, 390);
  assert.equal(order.discountAmount, 40);
  assert.equal(order.deliveryFee, 60);
  assert.equal(order.totalAmount, 410);
  assert.equal(order.statusHistory.length, 1);
  assert.equal(order.statusHistory[0].status, "pending");
  assert.equal(order.statusHistory[0].note, "Order placed. Cash on delivery.");
  assert.equal(order.__v, undefined);

  assert.equal(productOne.stock, 8);
  assert.equal(productTwo.stock, 2);
  assert.equal(cart.items.length, 0);
  assert.equal(cart.storeId, null);
  assert.equal(orderMock.orders.length, 1);
  assert.equal(orderMock.orders[0].orderNumber, order.orderNumber);

  const storedPayload = orderMock.calls.create[0];
  assert.equal(storedPayload.customerId, String(customer._id));
  assert.equal(storedPayload.storeId, String(store._id));
  assert.equal(storedPayload.totalAmount, 410);
  assert.equal(storedPayload.paymentMethod, "cod");
  assert.equal(storedPayload.paymentStatus, "unpaid");
  assert.equal(storedPayload.status, "pending");

  assert.equal(productMock.calls.findOneAndUpdate.length, 2);
  const firstFilter = productMock.calls.findOneAndUpdate[0].filter;
  assert.equal(String(firstFilter._id), String(productOne._id));
  assert.equal(firstFilter.isActive, true);
  assert.equal(String(firstFilter.storeId), String(store._id));
  assert.equal(firstFilter.stock.$gte, 2);
  assert.equal(
    productMock.calls.findOneAndUpdate[0].update.$inc.stock,
    -2
  );
  assert.equal(
    productMock.calls.findOneAndUpdate[1].update.$inc.stock,
    -3
  );

  assert.deepEqual(events, [
    "deduct",
    "deduct",
    "create-order",
    "clear-cart",
  ]);
  assert.equal(productMock.calls.updateOne.length, 0);
  assert.equal(orderMock.calls.deleteOne.length, 0);
});

test("Stripe Checkout uses server prices, keeps the cart pending, and reuses an open session", async (t) => {
  delete process.env.DELIVERY_FEE;
  const stripe = configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({
    customer,
    productOverrides: [
      { price: 120, discountPrice: 100, stock: 10 },
    ],
    cartQuantities: [2],
  });
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const tampered = await call("/api/payments/checkout-session", {
    method: "POST",
    token,
    body: { deliveryInfo: { ...VALID_DELIVERY }, amount: 0.01 },
  });
  assert.equal(tampered.status, 400);
  assert.equal(stripe.calls.createCheckoutSession.length, 0);

  const response = await call("/api/payments/checkout-session", {
    method: "POST",
    token,
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  assert.equal(response.status, 201);
  const payload = await response.json();
  assert.equal(payload.data.order.paymentMethod, "stripe");
  assert.equal(payload.data.order.paymentStatus, "unpaid");
  assert.equal(payload.data.order.totalAmount, 260);
  assert.equal(payload.data.order.currency, "usd");
  assert.equal(payload.data.checkoutSession.url, "https://checkout.stripe.test/session");
  assert.equal(fixture.cart.items.length, 1, "cart must remain until webhook confirmation");
  assert.equal(String(fixture.cart.storeId), String(fixture.store._id));
  assert.equal(fixture.products[0].stock, 8, "stock is reserved once");
  assert.equal(fixture.orderMock.orders.length, 1);
  assert.equal(stripe.calls.createCheckoutSession.length, 1);

  const { params, options } = stripe.calls.createCheckoutSession[0];
  assert.equal(params.mode, "payment");
  assert.equal(Object.hasOwn(params, "payment_method_types"), false);
  assert.equal(params.line_items[0].price_data.unit_amount, 10000);
  assert.equal(params.line_items[0].quantity, 2);
  assert.equal(params.line_items[1].price_data.unit_amount, 6000);
  assert.equal(options.idempotencyKey, `greenbasket-order-${payload.data.order.id}`);
  assert.equal(
    stripe.calls.createCheckoutSession[0].params.metadata.customerId,
    String(customer._id)
  );
  assert.ok(fixture.orderMock.orders[0].stripeCheckoutSessionId);

  const sessionId = payload.data.checkoutSession.id;
  const browserReturn = await call(
    `/api/payments/success?session_id=${sessionId}`,
    { token }
  );
  assert.equal(browserReturn.status, 200);
  assert.equal(
    (await browserReturn.json()).data.paymentStatus,
    "unpaid",
    "browser return must not confirm payment"
  );

  const otherCustomer = makeUserDoc("customer");
  User.findById = async (id) =>
    [customer, otherCustomer].find((user) => String(user._id) === String(id)) ??
    null;
  const foreignReturn = await call(
    `/api/payments/success?session_id=${sessionId}`,
    { token: signAccessToken(otherCustomer) }
  );
  assert.equal(foreignReturn.status, 404);

  const repeated = await call("/api/payments/checkout-session", {
    method: "POST",
    token,
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  assert.equal(repeated.status, 200);
  assert.equal(stripe.calls.createCheckoutSession.length, 1);
  assert.equal(stripe.calls.retrieveCheckoutSession.length, 1);
  assert.equal(fixture.orderMock.orders.length, 1);
  assert.equal(fixture.products[0].stock, 8);
});

test("concurrent identical Stripe checkout requests create at most one order and session", async (t) => {
  const stripe = configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({
    customer,
    productOverrides: [{ stock: 5 }],
    cartQuantities: [1],
  });
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);
  const request = () =>
    call("/api/payments/checkout-session", {
      method: "POST",
      token,
      body: { deliveryInfo: { ...VALID_DELIVERY } },
    });

  const responses = await Promise.all([request(), request()]);
  assert.deepEqual(
    responses.map((response) => response.status).sort(),
    [200, 201]
  );
  const payloads = await Promise.all(responses.map((response) => response.json()));
  assert.equal(payloads[0].data.order.id, payloads[1].data.order.id);
  assert.equal(
    payloads[0].data.checkoutSession.id,
    payloads[1].data.checkoutSession.id
  );
  assert.equal(fixture.orderMock.orders.length, 1);
  assert.equal(stripe.calls.createCheckoutSession.length, 1);
  assert.equal(fixture.products[0].stock, 4);
});

test("Stripe Checkout requires an authenticated customer", async (t) => {
  configureStripeTest();
  const manager = makeUserDoc("store_manager");
  installUserMock([manager]);
  const call = createHttpClient(await startTestServer(t));

  const unauthenticated = await call("/api/payments/checkout-session", {
    method: "POST",
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  assert.equal(unauthenticated.status, 401);

  const forbidden = await call("/api/payments/checkout-session", {
    method: "POST",
    token: signAccessToken(manager),
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  assert.equal(forbidden.status, 403);
});

test("Stripe session rejection preserves its order and safely retries with the same order idempotency key", async () => {
  const stripe = configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({
    customer,
    productOverrides: [{ stock: 5 }],
    cartQuantities: [2],
  });
  const createSession = stripeGateway.createCheckoutSession;
  let rejectOnce = true;
  stripeGateway.createCheckoutSession = async (...args) => {
    if (rejectOnce) {
      rejectOnce = false;
      const error = new Error("simulated Stripe request rejection");
      error.name = "StripeInvalidRequestError";
      error.type = "StripeInvalidRequestError";
      error.statusCode = 400;
      throw error;
    }
    return createSession(...args);
  };
  const req = {
    user: { id: String(customer._id) },
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  };
  const failed = await invoke(createStripeCheckoutSession, req);
  assert.equal(failed.nextError.statusCode, 502);
  assert.match(failed.nextError.message, /order is saved/i);
  assert.ok(!String(failed.nextError.message).includes("simulated Stripe request rejection"));
  assert.equal(fixture.orderMock.orders.length, 1);
  assert.equal(fixture.orderMock.calls.deleteOne.length, 0);
  assert.equal(fixture.products[0].stock, 3);
  assert.equal(fixture.cart.items.length, 1);
  assert.equal(fixture.cartMock.calls.findOneAndUpdate.length, 0);

  const savedOrderId = String(fixture.orderMock.orders[0]._id);
  const retry = await invoke(createStripeCheckoutSession, req);
  assert.equal(retry.res.statusCode, 200);
  assert.equal(retry.res.body.data.order.id, savedOrderId);
  assert.equal(fixture.orderMock.orders.length, 1);
  assert.equal(fixture.products[0].stock, 3);
  assert.equal(stripe.calls.createCheckoutSession.length, 1);
  assert.equal(Object.hasOwn(stripe.calls.createCheckoutSession[0].params, "payment_method_types"), false);
  assert.equal(
    stripe.calls.createCheckoutSession[0].options.idempotencyKey,
    `greenbasket-order-${savedOrderId}`
  );
});

test("ambiguous Stripe timeout preserves the order and retry recovers the provider session", async () => {
  const stripe = configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({ customer, productOverrides: [{ stock: 5 }], cartQuantities: [2] });
  const createSession = stripeGateway.createCheckoutSession;
  let first = true;
  let providerSession = null;
  stripeGateway.createCheckoutSession = async (...args) => {
    if (providerSession) return providerSession;
    providerSession = await createSession(...args);
    if (first) {
      first = false;
      const error = new Error("provider timeout");
      error.name = "StripeConnectionError";
      throw error;
    }
    return providerSession;
  };
  const req = { user: { id: String(customer._id) }, body: { deliveryInfo: { ...VALID_DELIVERY } } };
  const response = await invoke(createStripeCheckoutSession, req);
  assert.equal(response.nextError.statusCode, 503);
  assert.match(response.nextError.message, /order is saved/i);
  assert.equal(fixture.orderMock.orders.length, 1);
  assert.equal(fixture.products[0].stock, 3);
  assert.equal(fixture.orderMock.calls.deleteOne.length, 0);
  assert.equal(fixture.cart.items.length, 1);
  const recovered = await invoke(createStripeCheckoutSession, req);
  assert.equal(recovered.res.statusCode, 200);
  assert.equal(recovered.res.body.data.checkoutSession.id, providerSession.id);
  assert.equal(fixture.orderMock.orders.length, 1);
  assert.equal(fixture.products[0].stock, 3);
});

test("checkout quote uses current server prices and does not reserve stock or mutate the cart", async () => {
  delete process.env.DELIVERY_FEE;
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({
    customer,
    productOverrides: [{ price: 120, discountPrice: 100, stock: 5 }],
    cartQuantities: [2],
  });
  const { res, nextError } = await invoke(getCheckoutQuote, {
    user: { id: String(customer._id) },
    body: {},
  });
  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.quote.subtotal, 240);
  assert.equal(res.body.data.quote.discountAmount, 40);
  assert.equal(res.body.data.quote.deliveryFee, 60);
  assert.equal(res.body.data.quote.totalAmount, 260);
  assert.equal(fixture.products[0].stock, 5);
  assert.equal(fixture.orderMock.orders.length, 0);
  assert.equal(fixture.cart.items.length, 1);
});

test("Stripe Checkout rejects missing credentials before mutating stock or orders", async (t) => {
  configureStripeTest();
  delete process.env.STRIPE_SECRET_KEY;
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({
    customer,
    productOverrides: [{ stock: 5 }],
    cartQuantities: [2],
  });
  const call = createHttpClient(await startTestServer(t));

  const response = await call("/api/payments/checkout-session", {
    method: "POST",
    token: signAccessToken(customer),
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).message, /STRIPE_SECRET_KEY/);
  assert.equal(fixture.orderMock.orders.length, 0);
  assert.equal(fixture.products[0].stock, 5);
  assert.equal(fixture.cart.items.length, 1);
});

test("verified Stripe webhook marks the order paid and clears its unchanged cart exactly once", async (t) => {
  configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({
    customer,
    productOverrides: [{ stock: 5 }],
    cartQuantities: [2],
  });
  const baseUrl = await startTestServer(t);
  const call = createHttpClient(baseUrl);
  const token = signAccessToken(customer);
  const checkoutResponse = await call("/api/payments/checkout-session", {
    method: "POST",
    token,
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  assert.equal(checkoutResponse.status, 201);
  const checkout = (await checkoutResponse.json()).data;
  const session = await stripeGateway.retrieveCheckoutSession(
    checkout.checkoutSession.id
  );
  session.status = "complete";
  session.payment_status = "paid";
  session.payment_intent = "pi_test_paid";
  const event = {
    id: `evt_${oid().toHexString()}`,
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: { object: session },
  };
  const postWebhook = (signature) =>
    fetch(`${baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "stripe-signature": signature,
      },
      body: JSON.stringify(event),
    });

  const invalidSignature = await postWebhook("invalid");
  assert.equal(invalidSignature.status, 400);
  assert.equal(fixture.orderMock.orders[0].paymentStatus, "unpaid");

  const firstDelivery = await postWebhook("test-signature");
  assert.equal(firstDelivery.status, 200);
  assert.equal(fixture.orderMock.orders[0].paymentStatus, "paid");
  assert.equal(fixture.orderMock.orders[0].transactionId, "pi_test_paid");
  assert.ok(fixture.orderMock.orders[0].paidAt instanceof Date);
  assert.equal(fixture.cart.items.length, 0);
  assert.equal(fixture.products[0].stock, 3);

  const duplicateDelivery = await postWebhook("test-signature");
  assert.equal(duplicateDelivery.status, 200);
  assert.equal(fixture.orderMock.orders[0].paymentStatus, "paid");
  assert.equal(fixture.products[0].stock, 3);
});

test("verified paid webhook with no matching Order is not acknowledged as processed", async () => {
  configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({ customer, productOverrides: [{ stock: 5 }], cartQuantities: [2] });
  const checkout = await invoke(createStripeCheckoutSession, {
    user: { id: String(customer._id) },
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  const session = await stripeGateway.retrieveCheckoutSession(checkout.res.body.data.checkoutSession.id);
  session.status = "complete";
  session.payment_status = "paid";
  session.payment_intent = "pi_test_unmatched";
  session.metadata = { ...session.metadata, orderId: String(oid()) };
  const event = {
    id: `evt_${oid().toHexString()}`,
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: { object: session },
  };

  const result = await invoke(stripeWebhook, {
    body: Buffer.from(JSON.stringify(event)),
    get: (header) => header === "stripe-signature" ? "test-signature" : undefined,
  });

  assert.equal(result.nextError?.statusCode, 500);
  assert.equal(fixture.orderMock.orders[0].paymentStatus, PAYMENT_STATUSES.UNPAID);
  assert.equal(fixture.orderMock.orders[0].transactionId, null);
  assert.equal(fixture.orderMock.orders[0].paidAt, null);
  assert.equal(fixture.products[0].stock, 3);
});

test("expired Stripe checkout fails the order, restores reserved stock once, and leaves the cart", async (t) => {
  configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({
    customer,
    productOverrides: [{ stock: 5 }],
    cartQuantities: [2],
  });
  const baseUrl = await startTestServer(t);
  const call = createHttpClient(baseUrl);
  const checkoutResponse = await call("/api/payments/checkout-session", {
    method: "POST",
    token: signAccessToken(customer),
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  const checkout = (await checkoutResponse.json()).data;
  const session = await stripeGateway.retrieveCheckoutSession(
    checkout.checkoutSession.id
  );
  session.status = "expired";
  const event = {
    id: `evt_${oid().toHexString()}`,
    type: "checkout.session.expired",
    created: Math.floor(Date.now() / 1000),
    data: { object: session },
  };
  const postWebhook = () =>
    fetch(`${baseUrl}/api/payments/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "stripe-signature": "test-signature",
      },
      body: JSON.stringify(event),
    });

  assert.equal((await postWebhook()).status, 200);
  assert.equal(fixture.orderMock.orders[0].status, "cancelled");
  assert.equal(fixture.orderMock.orders[0].paymentStatus, "failed");
  assert.equal(fixture.products[0].stock, 5);
  assert.equal(fixture.cart.items.length, 1);

  assert.equal((await postWebhook()).status, 200);
  assert.equal(fixture.products[0].stock, 5);
});

test("late payment for a cancelled Stripe order is refunded and never revives the order", async (t) => {
  const stripe = configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({
    customer,
    productOverrides: [{ stock: 5 }],
    cartQuantities: [2],
  });
  const baseUrl = await startTestServer(t);
  const call = createHttpClient(baseUrl);
  const token = signAccessToken(customer);
  const checkoutResponse = await call("/api/payments/checkout-session", {
    method: "POST",
    token,
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  const checkout = (await checkoutResponse.json()).data;
  const cancelled = await call(
    `/api/orders/my/${checkout.order.id}/cancel`,
    { method: "POST", token }
  );
  assert.equal(cancelled.status, 200);
  assert.equal(fixture.products[0].stock, 5);

  const session = await stripeGateway.retrieveCheckoutSession(
    checkout.checkoutSession.id
  );
  session.status = "complete";
  session.payment_status = "paid";
  session.payment_intent = "pi_test_late";
  const event = {
    id: `evt_${oid().toHexString()}`,
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    data: { object: session },
  };
  const webhook = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "stripe-signature": "test-signature",
    },
    body: JSON.stringify(event),
  });

  assert.equal(webhook.status, 200);
  assert.equal(fixture.orderMock.orders[0].status, "cancelled");
  assert.equal(fixture.orderMock.orders[0].paymentStatus, "refunded");
  assert.equal(fixture.orderMock.orders[0].transactionId, "pi_test_late");
  assert.equal(stripe.calls.createRefund.length, 1);
  assert.equal(fixture.products[0].stock, 5);
  assert.equal(fixture.cart.items.length, 1);

  const duplicateWebhook = await fetch(`${baseUrl}/api/payments/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "stripe-signature": "test-signature",
    },
    body: JSON.stringify(event),
  });
  assert.equal(duplicateWebhook.status, 200);
  assert.equal(stripe.calls.createRefund.length, 1);
});

test("payment callback routes only report the authenticated customer's persisted state", async (t) => {
  configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({ customer });
  const baseUrl = await startTestServer(t);
  const call = createHttpClient(baseUrl);

  const invalid = await call("/api/payments/success?session_id=invalid", {
    token: signAccessToken(customer),
  });
  assert.equal(invalid.status, 400);
  const invalidOrder = await call("/api/payments/cancel?order_id=invalid", {
    token: signAccessToken(customer),
  });
  assert.equal(invalidOrder.status, 400);

  const unauthorized = await call(
    "/api/payments/success?session_id=cs_test_aaaaaaaaaaaaaaaaaaaaaaaa",
    {}
  );
  assert.equal(unauthorized.status, 401);
  assert.equal(fixture.orderMock.calls.findOne.length, 0);
});

test("Stripe orders cannot be fulfilled before payment or cancelled after payment", async (t) => {
  const store = makeStore();
  const manager = makeUserDoc("store_manager", {
    assignedStoreId: store._id,
  });
  store.managerId = manager._id;
  const order = makeOrderDoc({
    storeId: store._id,
    paymentMethod: PAYMENT_METHODS.STRIPE,
    paymentStatus: PAYMENT_STATUSES.UNPAID,
    stripeCheckoutSessionId: "cs_test_order_status",
  });
  const orderMock = installOrderMock([order]);
  installStoreMock([store]);
  installUserMock([manager]);
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  const prematureConfirmation = await call(
    `/api/orders/store/${order._id}/status`,
    {
      method: "PATCH",
      token,
      body: { status: ORDER_STATUSES.CONFIRMED },
    }
  );
  assert.equal(prematureConfirmation.status, 409);

  order.paymentStatus = PAYMENT_STATUSES.PAID;
  order.transactionId = "pi_test_paid";
  order.paidAt = new Date();
  const paidCancellation = await call(
    `/api/orders/store/${order._id}/status`,
    {
      method: "PATCH",
      token,
      body: { status: ORDER_STATUSES.CANCELLED },
    }
  );
  assert.equal(paidCancellation.status, 409);
  assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
});

test("HTTP order creation rejects missing or empty carts without touching orders or stock", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const product = makeProduct(store._id);
  const orderMock = installOrderMock([]);
  const productMock = installProductMock([product]);
  const storeCalls = installStoreMock([store]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  installCartMock([]);
  const missing = await call("/api/orders", {
    method: "POST",
    token,
    body: { ...VALID_BODY },
  });
  assert.equal(missing.status, 409);
  const missingBody = await missing.json();
  assert.equal(missingBody.success, false);
  assert.match(missingBody.message, /empty/i);

  const emptyCart = makeCartDoc({
    userId: customer._id,
    storeId: store._id,
    items: [],
  });
  const emptyMocks = installCartMock([emptyCart]);
  const empty = await call("/api/orders", {
    method: "POST",
    token,
    body: { ...VALID_BODY },
  });
  assert.equal(empty.status, 409);
  assert.match((await empty.json()).message, /empty/i);

  assert.equal(orderMock.orders.length, 0);
  assert.equal(orderMock.calls.create.length, 0);
  assert.equal(productMock.calls.findOneAndUpdate.length, 0);
  assert.equal(productMock.calls.find.length, 0);
  assert.equal(storeCalls.findById.length, 0);
  assert.equal(emptyMocks.carts[0].items.length, 0);
  assert.equal(product.stock, 10);
});

test("HTTP order creation validates payment method, delivery info, and rejects unexpected client fields", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const product = makeProduct(store._id);
  const cart = makeCartDoc({
    userId: customer._id,
    storeId: store._id,
    items: [{ productId: product._id, quantity: 1 }],
  });

  const orderMock = installOrderMock([]);
  const cartMock = installCartMock([cart]);
  const productMock = installProductMock([product]);
  const storeCalls = installStoreMock([store]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const invalidBodies = [
    ["missing paymentMethod", { deliveryInfo: { ...VALID_DELIVERY } }],
    ["card method", { ...VALID_BODY, paymentMethod: "card" }],
    ["stripe method", { ...VALID_BODY, paymentMethod: "stripe" }],
    ["non-string method", { ...VALID_BODY, paymentMethod: 1 }],
    ["missing deliveryInfo", { paymentMethod: "cod" }],
    ["null deliveryInfo", { paymentMethod: "cod", deliveryInfo: null }],
    ["array deliveryInfo", { paymentMethod: "cod", deliveryInfo: [] }],
    [
      "short customer name",
      { paymentMethod: "cod", deliveryInfo: { ...VALID_DELIVERY, name: "A" } },
    ],
    [
      "long customer name",
      {
        paymentMethod: "cod",
        deliveryInfo: { ...VALID_DELIVERY, name: "A".repeat(81) },
      },
    ],
    [
      "missing phone",
      {
        paymentMethod: "cod",
        deliveryInfo: {
          name: "Test Customer",
          address: "12 Market Road, Dhaka",
        },
      },
    ],
    [
      "bad phone",
      {
        paymentMethod: "cod",
        deliveryInfo: { ...VALID_DELIVERY, phone: "not-a-phone" },
      },
    ],
    [
      "long phone",
      {
        paymentMethod: "cod",
        deliveryInfo: { ...VALID_DELIVERY, phone: `+${"1".repeat(21)}` },
      },
    ],
    [
      "short address",
      {
        paymentMethod: "cod",
        deliveryInfo: { ...VALID_DELIVERY, address: "abc" },
      },
    ],
    [
      "long address",
      {
        paymentMethod: "cod",
        deliveryInfo: { ...VALID_DELIVERY, address: "A".repeat(301) },
      },
    ],
    [
      "unexpected delivery field",
      {
        paymentMethod: "cod",
        deliveryInfo: { ...VALID_DELIVERY, email: "x@example.com" },
      },
    ],
  ];

  for (const [label, body] of invalidBodies) {
    const response = await call("/api/orders", {
      method: "POST",
      token,
      body,
    });
    assert.equal(response.status, 400, `expected 400 for ${label}`);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.match(
      payload.message,
      /delivery|payment|contact|address|customer name/i
    );
  }

  const forbiddenFields = [
    ["price", 1],
    ["discountPrice", 1],
    ["originalPrice", 1],
    ["unitPrice", 1],
    ["lineSubtotal", 1],
    ["subtotal", 1],
    ["discountAmount", 1],
    ["deliveryFee", 0],
    ["totalAmount", 1],
    ["total", 1],
    ["items", []],
    ["customerId", String(oid())],
    ["storeId", String(oid())],
    ["orderNumber", "GB-20250101-ABCDEF12"],
    ["status", "delivered"],
    ["paymentStatus", "paid"],
    ["transactionId", "fake"],
    ["paidAt", new Date().toISOString()],
    ["role", "admin"],
  ];

  for (const [field, value] of forbiddenFields) {
    const response = await call("/api/orders", {
      method: "POST",
      token,
      body: { ...VALID_BODY, [field]: value },
    });
    assert.equal(response.status, 400, `expected 400 for client field ${field}`);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.match(payload.message, new RegExp(field));
  }

  assert.equal(cartMock.calls.findOne.length, 0);
  assert.equal(cartMock.calls.findOneAndUpdate.length, 0);
  assert.equal(productMock.calls.find.length, 0);
  assert.equal(productMock.calls.findOneAndUpdate.length, 0);
  assert.equal(productMock.calls.updateOne.length, 0);
  assert.equal(storeCalls.findById.length, 0);
  assert.equal(orderMock.calls.create.length, 0);
  assert.equal(orderMock.orders.length, 0);
  assert.equal(product.stock, 10);
  assert.equal(cart.items.length, 1);
});

test("HTTP order creation rejects malformed or inconsistent cart contents before DB lookups", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const product = makeProduct(store._id);
  const orderMock = installOrderMock([]);
  const cartMock = installCartMock([]);
  const productMock = installProductMock([product]);
  const storeCalls = installStoreMock([store]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);
  const productId = String(product._id);

  const cases = [
    [
      "invalid product id",
      {
        _id: oid(),
        userId: customer._id,
        storeId: store._id,
        items: [{ productId: "not-an-object-id", quantity: 1 }],
      },
      /invalid product/i,
    ],
    [
      "duplicate product",
      {
        _id: oid(),
        userId: customer._id,
        storeId: store._id,
        items: [
          { productId, quantity: 1 },
          { productId, quantity: 2 },
        ],
      },
      /duplicate/i,
    ],
    [
      "zero quantity",
      {
        _id: oid(),
        userId: customer._id,
        storeId: store._id,
        items: [{ productId, quantity: 0 }],
      },
      /invalid item quantity/i,
    ],
    [
      "fractional quantity",
      {
        _id: oid(),
        userId: customer._id,
        storeId: store._id,
        items: [{ productId, quantity: 1.5 }],
      },
      /invalid item quantity/i,
    ],
    [
      "missing store",
      {
        _id: oid(),
        userId: customer._id,
        storeId: null,
        items: [{ productId, quantity: 1 }],
      },
      /missing a valid store/i,
    ],
  ];

  for (const [label, fakeCart, pattern] of cases) {
    Cart.findOne = async () => fakeCart;
    const response = await call("/api/orders", {
      method: "POST",
      token,
      body: { ...VALID_BODY },
    });
    assert.equal(response.status, 409, `expected 409 for ${label}`);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.match(payload.message, pattern);
  }

  assert.equal(cartMock.calls.findOne.length, 0);
  assert.equal(productMock.calls.find.length, 0);
  assert.equal(productMock.calls.findOneAndUpdate.length, 0);
  assert.equal(productMock.calls.updateOne.length, 0);
  assert.equal(storeCalls.findById.length, 0);
  assert.equal(orderMock.calls.create.length, 0);
  assert.equal(orderMock.orders.length, 0);
  assert.equal(product.stock, 10);
});

test("HTTP order creation rejects missing/inactive store and missing/inactive/reassigned/out-of-stock products", async (t) => {
  const customer = makeUserDoc("customer");
  const token = signAccessToken(customer);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));

  const scenarios = [
    {
      label: "missing store",
      store: makeStore(),
      products: [],
      cartStoreId: oid(),
      pattern: /store.*unavailable/i,
    },
    {
      label: "inactive store",
      store: makeStore({ isActive: false }),
      products: [],
      pattern: /store.*unavailable/i,
    },
    {
      label: "missing product",
      store: makeStore(),
      products: [],
      cartProductId: oid(),
      pattern: /no longer available/i,
    },
    {
      label: "inactive product",
      store: makeStore(),
      productOverrides: { isActive: false },
      pattern: /no longer available/i,
    },
    {
      label: "product from another store",
      store: makeStore(),
      otherStore: makeStore(),
      productInOtherStore: true,
      pattern: /this cart's store/i,
    },
    {
      label: "insufficient stock",
      store: makeStore(),
      productOverrides: { stock: 1 },
      cartQuantity: 2,
      pattern: /insufficient stock/i,
    },
  ];

  for (const scenario of scenarios) {
    const store = scenario.store;
    let cartStoreId = scenario.cartStoreId ?? store._id;
    const productStoreId = scenario.productInOtherStore
      ? scenario.otherStore._id
      : store._id;
    const products =
      scenario.cartStoreId || scenario.cartProductId
        ? []
        : [
            makeProduct(productStoreId, {
              stock: 10,
              ...(scenario.productOverrides ?? {}),
            }),
          ];

    if (scenario.productInOtherStore) {
      cartStoreId = store._id;
    }

    const productId = scenario.cartProductId ?? products[0]?._id ?? oid();
    const cart = makeCartDoc({
      userId: customer._id,
      storeId: cartStoreId,
      items: [
        {
          productId,
          quantity: scenario.cartQuantity ?? 1,
        },
      ],
    });

    const orderMock = installOrderMock([]);
    const cartMock = installCartMock([cart]);
    const productMock = installProductMock(products);
    const stores = scenario.productInOtherStore
      ? [store, scenario.otherStore]
      : scenario.cartStoreId
        ? []
        : [store];
    installStoreMock(stores);

    const stockBefore = products.map((product) => product.stock);
    const cartBefore = cart.items.map((item) => ({
      productId: String(item.productId),
      quantity: item.quantity,
    }));
    const cartStoreBefore =
      cart.storeId === null ? null : String(cart.storeId);

    const response = await call("/api/orders", {
      method: "POST",
      token,
      body: { ...VALID_BODY },
    });
    assert.equal(response.status, 409, `expected 409 for ${scenario.label}`);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.match(payload.message, scenario.pattern);

    assert.equal(orderMock.calls.create.length, 0, scenario.label);
    assert.equal(orderMock.orders.length, 0, scenario.label);
    assert.equal(
      productMock.calls.findOneAndUpdate.length,
      0,
      scenario.label
    );
    assert.equal(productMock.calls.updateOne.length, 0, scenario.label);
    assert.deepEqual(
      products.map((product) => product.stock),
      stockBefore,
      scenario.label
    );
    assert.deepEqual(
      cart.items.map((item) => ({
        productId: String(item.productId),
        quantity: item.quantity,
      })),
      cartBefore,
      scenario.label
    );
    assert.equal(
      cart.storeId === null ? null : String(cart.storeId),
      cartStoreBefore,
      scenario.label
    );
    assert.equal(cartMock.calls.findOneAndUpdate.length, 0, scenario.label);
  }
});

test("HTTP order creation uses server-side delivery fee and exact decimal arithmetic", async (t) => {
  process.env.DELIVERY_FEE = "25.5";

  const customer = makeUserDoc("customer");
  const store = makeStore();

  const fixture = await setupCheckoutFixture({
    customer,
    store,
    productOverrides: [
      {
        name: "Olive Oil",
        price: 19.99,
        discountPrice: 15.5,
        unit: "bottle",
        stock: 10,
      },
    ],
    cartQuantities: [3],
  });
  const actualProduct = fixture.products[0];

  const call = createHttpClient(await startTestServer(t));
  const response = await call("/api/orders", {
    method: "POST",
    token: signAccessToken(customer),
    body: { ...VALID_BODY },
  });
  assert.equal(response.status, 201);

  const order = (await response.json()).data.order;
  assert.equal(order.items[0].originalPrice, 19.99);
  assert.equal(order.items[0].effectiveUnitPrice, 15.5);
  assert.equal(order.items[0].discountPerUnit, 4.49);
  assert.equal(order.items[0].discountAmount, 13.47);
  assert.equal(order.items[0].lineSubtotal, 46.5);
  assert.equal(order.subtotal, 59.97);
  assert.equal(order.discountAmount, 13.47);
  assert.equal(order.deliveryFee, 25.5);
  assert.equal(order.totalAmount, 72);
  assert.equal(actualProduct.stock, 7);
});

test("order creation restores earlier stock deductions when a later guarded deduction fails", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const productOne = makeProduct(store._id, {
    name: "Product One",
    stock: 10,
    price: 100,
    discountPrice: 90,
  });
  const productTwo = makeProduct(store._id, {
    name: "Product Two",
    stock: 5,
    price: 50,
    discountPrice: null,
  });
  const cart = makeCartDoc({
    userId: customer._id,
    storeId: store._id,
    items: [
      { productId: productOne._id, quantity: 2 },
      { productId: productTwo._id, quantity: 3 },
    ],
  });

  const orderMock = installOrderMock([]);
  const cartMock = installCartMock([cart]);
  const productMock = installProductMock([productOne, productTwo]);
  installStoreMock([store]);
  installUserMock([customer]);

  const baseDeduct = Product.findOneAndUpdate;
  Product.findOneAndUpdate = async (filter, update, options) => {
    if (String(filter._id) === String(productTwo._id)) {
      productMock.calls.findOneAndUpdate.push({ filter, update, options });
      return null;
    }
    return baseDeduct(filter, update, options);
  };

  const call = createHttpClient(await startTestServer(t));
  const response = await call("/api/orders", {
    method: "POST",
    token: signAccessToken(customer),
    body: { ...VALID_BODY },
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).success, false);

  assert.equal(orderMock.calls.create.length, 0);
  assert.equal(orderMock.orders.length, 0);
  assert.equal(cartMock.calls.findOneAndUpdate.length, 0);
  assert.equal(cart.items.length, 2);
  assert.equal(productOne.stock, 10, "first deduction must be rolled back");
  assert.equal(productTwo.stock, 5);
  assert.equal(productMock.calls.updateOne.length, 1);
  assert.equal(
    String(productMock.calls.updateOne[0].filter._id),
    String(productOne._id)
  );
  assert.equal(productMock.calls.updateOne[0].update.$inc.stock, 2);
});

test("order creation failure rolls back order and stock and preserves the cart", async (t) => {
  const customer = makeUserDoc("customer");
  const token = signAccessToken(customer);
  const call = createHttpClient(await startTestServer(t));

  async function makeFixture() {
    const store = makeStore();
    const productOne = makeProduct(store._id, {
      name: "Product One",
      stock: 10,
      price: 100,
      discountPrice: 90,
    });
    const productTwo = makeProduct(store._id, {
      name: "Product Two",
      stock: 5,
      price: 50,
      discountPrice: null,
    });
    const cart = makeCartDoc({
      userId: customer._id,
      storeId: store._id,
      items: [
        { productId: productOne._id, quantity: 2 },
        { productId: productTwo._id, quantity: 3 },
      ],
    });

    const orderMock = installOrderMock([]);
    const cartMock = installCartMock([cart]);
    const productMock = installProductMock([productOne, productTwo]);
    installStoreMock([store]);
    installUserMock([customer]);

    return {
      store,
      productOne,
      productTwo,
      cart,
      orderMock,
      cartMock,
      productMock,
    };
  }

  // 1. Order persistence fails after all stock was deducted.
  {
    const fixture = await makeFixture();
    const baseCreate = Order.create;
    Order.create = async () => {
      throw new Error("simulated order persistence failure");
    };
    const response = await call("/api/orders", {
      method: "POST",
      token,
      body: { ...VALID_BODY },
    });
    assert.equal(response.status, 500);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.equal(payload.message, "Unable to complete the order request.");
    assert.ok(!JSON.stringify(payload).includes("simulated"));
    assert.equal(fixture.orderMock.orders.length, 0);
    assert.equal(fixture.orderMock.calls.deleteOne.length, 0);
    assert.equal(fixture.productOne.stock, 10);
    assert.equal(fixture.productTwo.stock, 5);
    assert.equal(fixture.productMock.calls.updateOne.length, 2);
    assert.equal(fixture.cart.items.length, 2);
    assert.equal(fixture.cartMock.calls.findOneAndUpdate.length, 0);
    Order.create = baseCreate;
  }

  // 2. Guarded cart clear misses because the cart changed concurrently.
  {
    const fixture = await makeFixture();
    Cart.findOneAndUpdate = async () => null;
    const response = await call("/api/orders", {
      method: "POST",
      token,
      body: { ...VALID_BODY },
    });
    assert.equal(response.status, 409);
    assert.match((await response.json()).message, /cart changed/i);
    assert.equal(fixture.orderMock.calls.create.length, 1);
    assert.equal(fixture.orderMock.calls.deleteOne.length, 1);
    assert.equal(fixture.orderMock.orders.length, 0);
    assert.equal(fixture.productOne.stock, 10);
    assert.equal(fixture.productTwo.stock, 5);
    assert.equal(fixture.productMock.calls.updateOne.length, 2);
    assert.equal(fixture.cart.items.length, 2);
  }

  // 3. Cart clear throws an unexpected database error.
  {
    const fixture = await makeFixture();
    Cart.findOneAndUpdate = async () => {
      throw new Error("simulated cart clear failure");
    };
    const response = await call("/api/orders", {
      method: "POST",
      token,
      body: { ...VALID_BODY },
    });
    assert.equal(response.status, 500);
    const payload = await response.json();
    assert.equal(payload.message, "Unable to complete the order request.");
    assert.ok(!JSON.stringify(payload).includes("simulated"));
    assert.equal(fixture.orderMock.calls.deleteOne.length, 1);
    assert.equal(fixture.orderMock.orders.length, 0);
    assert.equal(fixture.productOne.stock, 10);
    assert.equal(fixture.productTwo.stock, 5);
    assert.equal(fixture.productMock.calls.updateOne.length, 2);
    assert.equal(fixture.cart.items.length, 2);
  }
});

test("order creation retries duplicate order numbers without restoring or re-deducting stock", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const product = makeProduct(store._id, { stock: 10 });

  const fixture = await setupCheckoutFixture({
    customer,
    store,
    productOverrides: [{ stock: 10 }],
    cartQuantities: [2],
  });
  const actualProduct = fixture.products[0];

  const baseCreate = Order.create;
  let attempts = 0;
  Order.create = async (payload) => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error("E11000 duplicate key error orderNumber_1");
      error.code = 11000;
      error.keyPattern = { orderNumber: 1 };
      throw error;
    }
    return baseCreate(payload);
  };

  const call = createHttpClient(await startTestServer(t));
  const response = await call("/api/orders", {
    method: "POST",
    token: signAccessToken(customer),
    body: { ...VALID_BODY },
  });
  assert.equal(response.status, 201);
  assert.equal(attempts, 2, "first duplicate order number should be retried");
  assert.equal(fixture.orderMock.calls.create.length, 1);
  assert.equal(fixture.orderMock.orders.length, 1);
  assert.equal(actualProduct.stock, 8);
  assert.equal(fixture.productMock.calls.findOneAndUpdate.length, 1);
  assert.equal(fixture.productMock.calls.updateOne.length, 0);
  assert.equal(fixture.cart.items.length, 0);
  assert.equal(fixture.cart.storeId, null);
});

// ---------------------------------------------------------------------------
// Order history and details
// ---------------------------------------------------------------------------

test("HTTP GET /api/orders/my returns only own orders, newest first, with pagination summaries", async (t) => {
  const customerA = makeUserDoc("customer");
  const customerB = makeUserDoc("customer");
  const storeOne = makeStore({ name: "Store One" });
  const storeTwo = makeStore({ name: "Store Two" });

  const orderA1 = makeOrderDoc({
    customerId: customerA._id,
    storeId: storeOne._id,
    status: "delivered",
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    items: [makeOrderItem(oid(), { quantity: 1 })],
  });
  const orderA2 = makeOrderDoc({
    customerId: customerA._id,
    storeId: storeTwo._id,
    status: "pending",
    createdAt: new Date("2025-01-02T00:00:00.000Z"),
    items: [makeOrderItem(oid(), { quantity: 2 })],
  });
  const orderA3 = makeOrderDoc({
    customerId: customerA._id,
    storeId: storeOne._id,
    status: "confirmed",
    statusHistory: [
      {
        status: "pending",
        changedAt: new Date("2025-01-03T00:00:00.000Z"),
        note: "Order placed.",
      },
      {
        status: "confirmed",
        changedAt: new Date("2025-01-03T01:00:00.000Z"),
        note: "Confirmed.",
      },
    ],
    createdAt: new Date("2025-01-03T00:00:00.000Z"),
    items: [makeOrderItem(oid(), { quantity: 4 })],
  });
  const orderB1 = makeOrderDoc({
    customerId: customerB._id,
    storeId: storeOne._id,
    status: "pending",
    createdAt: new Date("2025-01-04T00:00:00.000Z"),
  });

  const orderMock = installOrderMock([orderA1, orderA2, orderA3, orderB1]);
  const storeCalls = installStoreMock([storeOne, storeTwo]);
  installUserMock([customerA, customerB]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customerA);

  const pageOne = await call("/api/orders/my?page=1&limit=2", { token });
  assert.equal(pageOne.status, 200);
  const pageOneBody = await pageOne.json();
  assert.equal(pageOneBody.success, true);
  assert.equal(pageOneBody.data.orders.length, 2);
  assert.deepEqual(
    pageOneBody.data.orders.map((order) => order.id),
    [String(orderA3._id), String(orderA2._id)]
  );
  assert.equal(
    pageOneBody.data.orders.some((order) => order.id === String(orderB1._id)),
    false,
    "other customers' orders must never be listed"
  );

  const summary = pageOneBody.data.orders[0];
  assert.equal(summary.orderNumber, orderA3.orderNumber);
  assert.equal(summary.storeId, String(storeOne._id));
  assert.equal(summary.storeName, "Store One");
  assert.equal(summary.createdAt, orderA3.createdAt.toISOString());
  assert.equal(summary.totalAmount, orderA3.totalAmount);
  assert.equal(summary.paymentMethod, "cod");
  assert.equal(summary.paymentStatus, "unpaid");
  assert.equal(summary.status, "confirmed");
  assert.equal(summary.itemCount, 4);
  assert.equal(summary.deliveryInfo, undefined);
  assert.equal(summary.items, undefined);
  assert.ok(!JSON.stringify(pageOneBody).includes(VALID_DELIVERY.address));
  assert.deepEqual(pageOneBody.data.pagination, {
    page: 1,
    limit: 2,
    total: 3,
    totalPages: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });

  assert.deepEqual(orderMock.calls.find[0], { customerId: String(customerA._id) });
  assert.deepEqual(orderMock.calls.countDocuments[0], {
    customerId: String(customerA._id),
  });

  const pageTwo = await call("/api/orders/my?page=2&limit=2", { token });
  assert.equal(pageTwo.status, 200);
  const pageTwoBody = await pageTwo.json();
  assert.deepEqual(
    pageTwoBody.data.orders.map((order) => order.id),
    [String(orderA1._id)]
  );
  assert.equal(pageTwoBody.data.orders[0].storeName, "Store One");
  assert.deepEqual(pageTwoBody.data.pagination, {
    page: 2,
    limit: 2,
    total: 3,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });

  // Pagination uses the authenticated customer's id even if query params try to override it.
  const findCallsBefore = orderMock.calls.find.length;
  const countCallsBefore = orderMock.calls.countDocuments.length;
  for (const query of [
    "page=0",
    "page=-1",
    "page=1.5",
    "page=abc",
    "limit=0",
    "limit=51",
    "limit=abc",
    "status=pending",
    `customerId=${oid()}`,
  ]) {
    const response = await call(`/api/orders/my?${query}`, { token });
    assert.equal(response.status, 400, `expected 400 for query ${query}`);
    assert.equal((await response.json()).success, false);
  }
  assert.equal(orderMock.calls.find.length, findCallsBefore);
  assert.equal(orderMock.calls.countDocuments.length, countCallsBefore);
  assert.ok(storeCalls.find.length >= 2);
});

test("HTTP GET /api/orders/my/:id returns own order snapshots and hides other customers' orders", async (t) => {
  const customerA = makeUserDoc("customer");
  const customerB = makeUserDoc("customer");
  const store = makeStore({ name: "History Store" });
  const historicalProductId = oid();

  const orderA = makeOrderDoc({
    customerId: customerA._id,
    storeId: store._id,
    status: "delivered",
    statusHistory: [
      {
        status: "pending",
        changedAt: new Date("2025-01-01T00:00:00.000Z"),
        note: "Order placed.",
      },
      {
        status: "confirmed",
        changedAt: new Date("2025-01-01T01:00:00.000Z"),
        note: "Confirmed.",
      },
      {
        status: "delivered",
        changedAt: new Date("2025-01-02T00:00:00.000Z"),
        note: "Delivered.",
      },
    ],
    items: [
      makeOrderItem(historicalProductId, {
        name: "Archived Product Snapshot",
        image: "https://example.com/images/archived.jpg",
        unit: "pack",
        quantity: 3,
        originalPrice: 100,
        effectiveUnitPrice: 80,
      }),
    ],
  });
  const orderB = makeOrderDoc({
    customerId: customerB._id,
    storeId: store._id,
    createdAt: new Date("2025-01-05T00:00:00.000Z"),
  });

  const orderMock = installOrderMock([orderA, orderB]);
  installStoreMock([store]);
  const productMock = installProductMock([]);
  installUserMock([customerA, customerB]);

  const call = createHttpClient(await startTestServer(t));
  const tokenA = signAccessToken(customerA);
  const tokenB = signAccessToken(customerB);

  const own = await call(`/api/orders/my/${orderA._id}`, { token: tokenA });
  assert.equal(own.status, 200);
  const ownBody = await own.json();
  assert.equal(ownBody.success, true);
  const order = ownBody.data.order;
  assert.equal(order.id, String(orderA._id));
  assert.equal(order.orderNumber, orderA.orderNumber);
  assert.equal(order.store.id, String(store._id));
  assert.equal(order.store.name, "History Store");
  assert.equal(order.items.length, 1);
  assert.equal(order.items[0].productId, String(historicalProductId));
  assert.equal(order.items[0].name, "Archived Product Snapshot");
  assert.equal(order.items[0].image, "https://example.com/images/archived.jpg");
  assert.equal(order.items[0].unit, "pack");
  assert.equal(order.items[0].quantity, 3);
  assert.equal(order.items[0].originalPrice, 100);
  assert.equal(order.items[0].effectiveUnitPrice, 80);
  assert.equal(order.items[0].discountPerUnit, 20);
  assert.equal(order.items[0].discountAmount, 60);
  assert.equal(order.items[0].lineSubtotal, 240);
  assert.equal(order.subtotal, 300);
  assert.equal(order.discountAmount, 60);
  assert.equal(order.deliveryFee, 60);
  assert.equal(order.totalAmount, 300);
  assert.deepEqual(order.deliveryInfo, { ...VALID_DELIVERY });
  assert.equal(order.paymentMethod, "cod");
  assert.equal(order.paymentStatus, "unpaid");
  assert.equal(order.transactionId, null);
  assert.equal(order.paidAt, null);
  assert.equal(order.status, "delivered");
  assert.equal(order.statusHistory.length, 3);
  assert.equal(order.statusHistory[2].status, "delivered");
  assert.equal(order.__v, undefined);
  assert.equal(productMock.calls.find.length, 0, "details must use stored snapshots");
  assert.deepEqual(orderMock.calls.findOne[0], {
    _id: String(orderA._id),
    customerId: String(customerA._id),
  });

  const otherCustomerOrder = await call(`/api/orders/my/${orderB._id}`, {
    token: tokenA,
  });
  assert.equal(otherCustomerOrder.status, 404);
  assert.equal((await otherCustomerOrder.json()).message, "Order not found.");

  const reverseOther = await call(`/api/orders/my/${orderA._id}`, {
    token: tokenB,
  });
  assert.equal(reverseOther.status, 404);

  const missing = await call(`/api/orders/my/${oid()}`, { token: tokenA });
  assert.equal(missing.status, 404);

  const findOneCallsBefore = orderMock.calls.findOne.length;
  const malformed = await call("/api/orders/my/not-an-object-id", {
    token: tokenA,
  });
  assert.equal(malformed.status, 400);
  assert.equal(orderMock.calls.findOne.length, findOneCallsBefore);
});

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

test("HTTP pending order cancellation updates status, appends history, and restores stock once", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const productOne = makeProduct(store._id, {
    name: "Product One",
    stock: 8,
    price: 100,
    discountPrice: 90,
  });
  const productTwo = makeProduct(store._id, {
    name: "Product Two",
    stock: 2,
    price: 50,
    discountPrice: null,
  });
  const order = makeOrderDoc({
    customerId: customer._id,
    storeId: store._id,
    items: [
      makeOrderItem(productOne._id, {
        name: "Product One",
        quantity: 2,
        originalPrice: 100,
        effectiveUnitPrice: 90,
      }),
      makeOrderItem(productTwo._id, {
        name: "Product Two",
        quantity: 3,
        originalPrice: 50,
        effectiveUnitPrice: 50,
      }),
    ],
  });

  const orderMock = installOrderMock([order]);
  const productMock = installProductMock([productOne, productTwo]);
  installStoreMock([store]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const response = await call(`/api/orders/my/${order._id}/cancel`, {
    method: "POST",
    token,
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.message, "Order cancelled successfully.");

  const cancelled = body.data.order;
  assert.equal(cancelled.id, String(order._id));
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.statusHistory.length, 2);
  assert.equal(cancelled.statusHistory[0].status, "pending");
  assert.equal(cancelled.statusHistory[1].status, "cancelled");
  assert.match(cancelled.statusHistory[1].note, /cancelled/i);
  assert.equal(cancelled.totalAmount, order.totalAmount);
  assert.equal(cancelled.store.id, String(store._id));

  assert.equal(order.status, "cancelled");
  assert.equal(order.statusHistory.length, 2);
  assert.equal(productOne.stock, 10);
  assert.equal(productTwo.stock, 5);

  assert.equal(productMock.calls.updateOne.length, 2);
  assert.equal(
    productMock.calls.updateOne[0].update.$inc.stock,
    2
  );
  assert.equal(
    productMock.calls.updateOne[1].update.$inc.stock,
    3
  );
  assert.equal(orderMock.calls.findOneAndUpdate.length, 1);
  assert.equal(orderMock.calls.findOneAndUpdate[0].filter.status, "pending");
  assert.equal(
    String(orderMock.calls.findOneAndUpdate[0].filter.customerId),
    String(customer._id)
  );
  assert.equal(
    orderMock.calls.findOneAndUpdate[0].update.$set.status,
    "cancelled"
  );
  assert.equal(
    orderMock.calls.findOneAndUpdate[0].update.$push.statusHistory.status,
    "cancelled"
  );
});

test("HTTP cancellation rejects non-pending orders and other customers' orders without restoring stock", async (t) => {
  const customerA = makeUserDoc("customer");
  const customerB = makeUserDoc("customer");
  const store = makeStore();
  const tokenA = signAccessToken(customerA);
  const tokenB = signAccessToken(customerB);
  installUserMock([customerA, customerB]);

  const call = createHttpClient(await startTestServer(t));

  for (const status of [
    "confirmed",
    "ready_for_delivery",
    "out_for_delivery",
    "delivered",
    "cancelled",
  ]) {
    const product = makeProduct(store._id, { stock: 7 });
    const order = makeOrderDoc({
      customerId: customerA._id,
      storeId: store._id,
      status,
      statusHistory: [
        {
          status: "pending",
          changedAt: new Date("2025-01-01T00:00:00.000Z"),
          note: "Order placed.",
        },
        {
          status,
          changedAt: new Date("2025-01-01T01:00:00.000Z"),
          note: `Status ${status}.`,
        },
      ],
      items: [makeOrderItem(product._id, { quantity: 2 })],
    });

    const orderMock = installOrderMock([order]);
    const productMock = installProductMock([product]);
    installStoreMock([store]);

    const response = await call(`/api/orders/my/${order._id}/cancel`, {
      method: "POST",
      token: tokenA,
    });
    assert.equal(response.status, 409, `expected 409 for status ${status}`);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.match(payload.message, /cannot be cancelled/i);

    assert.equal(order.status, status);
    assert.equal(order.statusHistory.length, 2);
    assert.equal(product.stock, 7);
    assert.equal(productMock.calls.updateOne.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
  }

  // Another customer's pending order must look non-existent.
  {
    const product = makeProduct(store._id, { stock: 7 });
    const order = makeOrderDoc({
      customerId: customerB._id,
      storeId: store._id,
      items: [makeOrderItem(product._id, { quantity: 2 })],
    });
    const orderMock = installOrderMock([order]);
    const productMock = installProductMock([product]);
    installStoreMock([store]);

    const response = await call(`/api/orders/my/${order._id}/cancel`, {
      method: "POST",
      token: tokenA,
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).message, "Order not found.");
    assert.equal(order.status, "pending");
    assert.equal(order.statusHistory.length, 1);
    assert.equal(product.stock, 7);
    assert.equal(productMock.calls.updateOne.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
  }

  // Malformed order id is rejected before any DB lookup.
  {
    const orderMock = installOrderMock([]);
    const response = await call("/api/orders/my/not-an-object-id/cancel", {
      method: "POST",
      token: tokenB,
    });
    assert.equal(response.status, 400);
    assert.equal(orderMock.calls.findOne.length, 0);
  }
});

test("HTTP repeated and concurrent cancellation restores stock at most once", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const token = signAccessToken(customer);
  installUserMock([customer]);
  const call = createHttpClient(await startTestServer(t));

  function makeFixture() {
    const productOne = makeProduct(store._id, { stock: 8 });
    const productTwo = makeProduct(store._id, { stock: 2 });
    const order = makeOrderDoc({
      customerId: customer._id,
      storeId: store._id,
      items: [
        makeOrderItem(productOne._id, { quantity: 2 }),
        makeOrderItem(productTwo._id, { quantity: 3 }),
      ],
    });
    const orderMock = installOrderMock([order]);
    const productMock = installProductMock([productOne, productTwo]);
    installStoreMock([store]);
    return { order, orderMock, productMock, productOne, productTwo };
  }

  // Sequential repeated cancellation.
  {
    const fixture = makeFixture();
    const first = await call(`/api/orders/my/${fixture.order._id}/cancel`, {
      method: "POST",
      token,
    });
    assert.equal(first.status, 200);

    const second = await call(`/api/orders/my/${fixture.order._id}/cancel`, {
      method: "POST",
      token,
    });
    assert.equal(second.status, 409);
    assert.match((await second.json()).message, /cannot be cancelled/i);

    assert.equal(fixture.order.status, "cancelled");
    assert.equal(fixture.order.statusHistory.length, 2);
    assert.equal(fixture.productOne.stock, 10);
    assert.equal(fixture.productTwo.stock, 5);
    assert.equal(fixture.productMock.calls.updateOne.length, 2);
    assert.equal(fixture.orderMock.calls.findOneAndUpdate.length, 1);
  }

  // Concurrent cancellation attempts.
  {
    const fixture = makeFixture();
    const [responseOne, responseTwo] = await Promise.all([
      call(`/api/orders/my/${fixture.order._id}/cancel`, {
        method: "POST",
        token,
      }),
      call(`/api/orders/my/${fixture.order._id}/cancel`, {
        method: "POST",
        token,
      }),
    ]);

    assert.deepEqual(
      [responseOne.status, responseTwo.status].sort((a, b) => a - b),
      [200, 409]
    );
    const bodies = await Promise.all([responseOne.json(), responseTwo.json()]);
    const failed = bodies.find((body) => body.success === false);
    assert.ok(failed);
    assert.match(failed.message, /cancelled|cancelled before/i);

    assert.equal(fixture.order.status, "cancelled");
    assert.equal(fixture.order.statusHistory.length, 2);
    assert.equal(fixture.productOne.stock, 10);
    assert.equal(fixture.productTwo.stock, 5);
    assert.equal(fixture.productMock.calls.updateOne.length, 2);
    assert.equal(fixture.orderMock.calls.findOneAndUpdate.length, 1);
  }
});

test("paid invoice endpoint returns a PDF only for the owning customer and eligible order", async () => {
  const customer = makeUserDoc("customer");
  const otherCustomer = makeUserDoc("customer");
  const store = makeStore();
  const paidOrder = makeOrderDoc({
    customerId: customer._id,
    storeId: store._id,
    paymentMethod: PAYMENT_METHODS.STRIPE,
    paymentStatus: PAYMENT_STATUSES.PAID,
    transactionId: "pi_test_invoice",
    paidAt: new Date("2026-12-23T08:00:00.000Z"),
    currency: "usd",
  });
  installOrderMock([paidOrder]);
  installStoreMock([store]);
  installUserMock([customer, otherCustomer]);
  const ownInvoice = await invoke(getMyPaidOrderInvoice, {
    user: { id: String(customer._id), name: customer.name, email: customer.email },
    params: { id: String(paidOrder._id) },
  });
  assert.equal(ownInvoice.res.statusCode, 200);
  assert.equal(ownInvoice.res.headers["Content-Type"], "application/pdf");
  assert.match(ownInvoice.res.headers["Content-Disposition"], /^attachment; filename="GreenBasket-Invoice-GB-/);
  assert.ok(Buffer.isBuffer(ownInvoice.res.body));
  assert.equal(ownInvoice.res.body.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.match(ownInvoice.res.body.toString("ascii"), /pi_test_invoice/);

  const foreignInvoice = await invoke(getMyPaidOrderInvoice, {
    user: { id: String(otherCustomer._id), name: otherCustomer.name, email: otherCustomer.email },
    params: { id: String(paidOrder._id) },
  });
  assert.equal(foreignInvoice.nextError.statusCode, 404);

  paidOrder.paymentStatus = PAYMENT_STATUSES.UNPAID;
  const unpaidInvoice = await invoke(getMyPaidOrderInvoice, {
    user: { id: String(customer._id), name: customer.name, email: customer.email },
    params: { id: String(paidOrder._id) },
  });
  assert.equal(unpaidInvoice.nextError.statusCode, 409);

  paidOrder.paymentStatus = PAYMENT_STATUSES.FAILED;
  const failedInvoice = await invoke(getMyPaidOrderInvoice, {
    user: { id: String(customer._id), name: customer.name, email: customer.email },
    params: { id: String(paidOrder._id) },
  });
  assert.equal(failedInvoice.nextError.statusCode, 409);

  paidOrder.paymentStatus = PAYMENT_STATUSES.PAID;
  paidOrder.status = ORDER_STATUSES.CANCELLED;
  const cancelledInvoice = await invoke(getMyPaidOrderInvoice, {
    user: { id: String(customer._id), name: customer.name, email: customer.email },
    params: { id: String(paidOrder._id) },
  });
  assert.equal(cancelledInvoice.nextError.statusCode, 409);
});

test("invoice PDF is generated from persisted order fields with genuine PDF structure", () => {
  const order = makeOrderDoc({
    paymentMethod: PAYMENT_METHODS.STRIPE,
    paymentStatus: PAYMENT_STATUSES.PAID,
    transactionId: "pi_persisted_record",
    paidAt: new Date("2026-12-23T08:00:00.000Z"),
    currency: "usd",
  }).toPublicJSON();
  const pdf = createInvoicePdf({ order, customer: { name: "Persisted Buyer", email: "buyer@example.test" } });
  const source = pdf.toString("ascii");
  assert.equal(source.slice(0, 5), "%PDF-");
  assert.match(source, /GreenBasket/);
  assert.match(source, /Persisted Buyer/);
  assert.match(source, /buyer@example\.test/);
  assert.match(source, /pi_persisted_record/);
  assert.match(source, /xref/);
  assert.match(source, /Page 1 of 1/);
});

test("payment return details expose persisted order data without confirming unpaid orders", async () => {
  const customer = makeUserDoc("customer");
  const order = makeOrderDoc({
    customerId: customer._id,
    paymentMethod: PAYMENT_METHODS.STRIPE,
    paymentStatus: PAYMENT_STATUSES.UNPAID,
    transactionId: null,
    paidAt: null,
  });
  installOrderMock([order]);
  const { res, nextError } = await invoke((req, response, next) =>
    getPaymentResult(req, response, next, "cancel"), {
    user: { id: String(customer._id), name: customer.name, email: customer.email },
    query: { order_id: String(order._id) },
  });
  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.paymentStatus, PAYMENT_STATUSES.UNPAID);
  assert.equal(res.body.data.order.id, String(order._id));
  assert.equal(res.body.data.order.items[0].quantity, order.items[0].quantity);
  assert.equal(res.body.data.order.deliveryInfo.address, order.deliveryInfo.address);
  assert.equal(res.body.data.order.transactionId, null);
});

test("verified payment webhook confirms once and duplicate delivery does not repeat payment or stock transitions", async () => {
  configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({ customer, productOverrides: [{ stock: 5 }], cartQuantities: [2] });
  const checkout = await invoke(createStripeCheckoutSession, {
    user: { id: String(customer._id) },
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  const session = await stripeGateway.retrieveCheckoutSession(checkout.res.body.data.checkoutSession.id);
  session.status = "complete";
  session.payment_status = "paid";
  session.payment_intent = "pi_test_once";
  const event = { id: `evt_${oid().toHexString()}`, type: "checkout.session.completed", created: Math.floor(Date.now() / 1000), data: { object: session } };
  const deliver = () => invoke(stripeWebhook, {
    body: Buffer.from(JSON.stringify(event)),
    get: (header) => header === "stripe-signature" ? "test-signature" : undefined,
  });

  const first = await deliver();
  assert.equal(first.res.statusCode, 200);
  assert.equal(fixture.orderMock.orders[0].paymentStatus, PAYMENT_STATUSES.PAID);
  assert.equal(fixture.orderMock.orders[0].transactionId, "pi_test_once");
  assert.ok(fixture.orderMock.orders[0].paidAt instanceof Date);
  assert.equal(fixture.cart.items.length, 0);
  const clearCount = fixture.cartMock.calls.findOneAndUpdate.length;

  const duplicate = await deliver();
  assert.equal(duplicate.res.statusCode, 200);
  assert.equal(fixture.orderMock.orders[0].paymentStatus, PAYMENT_STATUSES.PAID);
  assert.equal(fixture.products[0].stock, 3);
  assert.equal(fixture.cartMock.calls.findOneAndUpdate.length, clearCount + 1);
});

test("expired Stripe session marks the saved order failed and restores stock once", async () => {
  configureStripeTest();
  const customer = makeUserDoc("customer");
  const fixture = await setupCheckoutFixture({ customer, productOverrides: [{ stock: 5 }], cartQuantities: [2] });
  const checkout = await invoke(createStripeCheckoutSession, {
    user: { id: String(customer._id) },
    body: { deliveryInfo: { ...VALID_DELIVERY } },
  });
  const session = await stripeGateway.retrieveCheckoutSession(checkout.res.body.data.checkoutSession.id);
  session.status = "expired";
  const event = { id: `evt_${oid().toHexString()}`, type: "checkout.session.expired", created: Math.floor(Date.now() / 1000), data: { object: session } };
  const deliver = () => invoke(stripeWebhook, {
    body: Buffer.from(JSON.stringify(event)),
    get: (header) => header === "stripe-signature" ? "test-signature" : undefined,
  });

  assert.equal((await deliver()).res.statusCode, 200);
  assert.equal(fixture.orderMock.orders[0].paymentStatus, PAYMENT_STATUSES.FAILED);
  assert.equal(fixture.orderMock.orders[0].status, ORDER_STATUSES.CANCELLED);
  assert.equal(fixture.products[0].stock, 5);
  assert.equal((await deliver()).res.statusCode, 200);
  assert.equal(fixture.products[0].stock, 5);
  assert.equal(fixture.productMock.calls.updateOne.length, 1);
});

test("order controller maps unexpected database failures to a safe generic 500 error", async () => {
  const customerId = String(oid());
  Order.find = () => {
    throw new Error("secret database stack details");
  };

  const { res, nextError } = await invoke(getMyOrders, {
    user: { id: customerId, role: "customer" },
    query: {},
  });

  assert.equal(res.statusCode, 0, "controller should hand errors to next()");
  assert.ok(nextError);
  assert.equal(nextError.statusCode, 500);
  assert.equal(nextError.message, "Unable to complete the order request.");
  assert.ok(!String(nextError.message).includes("secret"));
  assert.ok(nextError.cause instanceof Error);
});
