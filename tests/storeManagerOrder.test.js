import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import app from "../src/app.js";
import Order, {
  ORDER_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
} from "../src/models/Order.js";
import Product from "../src/models/Product.js";
import Store from "../src/models/Store.js";
import User from "../src/models/User.js";
import { signAccessToken } from "../src/lib/jwt.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const originals = {
  orderFindOne: Order.findOne,
  orderFindOneAndUpdate: Order.findOneAndUpdate,
  orderFind: Order.find,
  orderCountDocuments: Order.countDocuments,
  orderUpdateOne: Order.updateOne,
  productUpdateOne: Product.updateOne,
  storeFindById: Store.findById,
  userFindById: User.findById,
};

test.afterEach(() => {
  Order.findOne = originals.orderFindOne;
  Order.findOneAndUpdate = originals.orderFindOneAndUpdate;
  Order.find = originals.orderFind;
  Order.countDocuments = originals.orderCountDocuments;
  Order.updateOne = originals.orderUpdateOne;
  Product.updateOne = originals.productUpdateOne;
  Store.findById = originals.storeFindById;
  User.findById = originals.userFindById;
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

function oid() {
  return new mongoose.Types.ObjectId();
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function makeOrderNumber() {
  const suffix = oid().toHexString().slice(-8).toUpperCase();
  return `GB-20250101-${suffix}`;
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

function makeManagerWithStore(storeOverrides = {}, managerOverrides = {}) {
  const manager = makeUserDoc("store_manager", managerOverrides);
  const store = makeStore({ managerId: manager._id, ...storeOverrides });

  if (!hasOwn(managerOverrides, "assignedStoreId")) {
    manager.assignedStoreId = store._id;
  }

  return { manager, store };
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
    overrides.discountPerUnit ??
    round2(base.originalPrice - base.effectiveUnitPrice);

  return {
    ...base,
    discountPerUnit,
    discountAmount:
      overrides.discountAmount ??
      round2(discountPerUnit * base.quantity),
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

const STATUS_CHAIN = [
  ORDER_STATUSES.PENDING,
  ORDER_STATUSES.CONFIRMED,
  ORDER_STATUSES.READY_FOR_DELIVERY,
  ORDER_STATUSES.OUT_FOR_DELIVERY,
  ORDER_STATUSES.DELIVERED,
];

function makeHistoryForStatus(status) {
  if (status === ORDER_STATUSES.CANCELLED) {
    return [
      {
        status: ORDER_STATUSES.PENDING,
        changedAt: new Date("2025-01-01T00:00:00.000Z"),
        note: "Order placed.",
      },
      {
        status: ORDER_STATUSES.CANCELLED,
        changedAt: new Date("2025-01-01T01:00:00.000Z"),
        note: "Cancelled.",
      },
    ];
  }

  const index = STATUS_CHAIN.indexOf(status);
  return STATUS_CHAIN.slice(0, index + 1).map((entryStatus, entryIndex) => ({
    status: entryStatus,
    changedAt: new Date(Date.UTC(2025, 0, 1, entryIndex)),
    note: `Status ${entryStatus}.`,
  }));
}

function makeOrderWithStatus(status, overrides = {}) {
  return makeOrderDoc({
    status,
    statusHistory: makeHistoryForStatus(status),
    ...overrides,
  });
}

function snapshotHistory(order) {
  return order.statusHistory.map((entry) => ({
    status: entry.status,
    changedAt: new Date(entry.changedAt).toISOString(),
    note: entry.note ?? null,
  }));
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
          let matches = true;
          if (
            condition.status !== undefined &&
            entry.status !== condition.status
          ) {
            matches = false;
          }
          if (
            condition.changedAt !== undefined &&
            new Date(entry.changedAt).getTime() !==
              new Date(condition.changedAt).getTime()
          ) {
            matches = false;
          }
          return !matches;
        })
        .map((entry) => ({
          status: entry.status,
          changedAt: entry.changedAt,
          note: entry.note,
        }));
      doc.set("statusHistory", remaining);
      doc.markModified?.("statusHistory");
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
    updateOne: [],
  };

  Order.findOne = async (filter = {}) => {
    calls.findOne.push(filter);
    if (options.beforeFindOne) await options.beforeFindOne(filter);
    return orders.find((doc) => matchesOrderFilter(doc, filter)) ?? null;
  };

  Order.findOneAndUpdate = async (
    filter = {},
    update = {},
    updateOptions = {}
  ) => {
    calls.findOneAndUpdate.push({ filter, update, options: updateOptions });
    if (options.beforeFindOneAndUpdate) {
      await options.beforeFindOneAndUpdate({ filter, update, calls });
    }
    const doc = orders.find((candidate) =>
      matchesOrderFilter(candidate, filter)
    );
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
    if (options.beforeCountDocuments) {
      await options.beforeCountDocuments(filter);
    }
    return orders.filter((doc) => matchesOrderFilter(doc, filter)).length;
  };

  Order.updateOne = async (filter = {}, update = {}) => {
    calls.updateOne.push({ filter, update });
    if (options.beforeOrderUpdateOne) {
      await options.beforeOrderUpdateOne({ filter, update, calls });
    }
    const doc = orders.find((candidate) =>
      matchesOrderFilter(candidate, filter)
    );
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    applyOrderUpdate(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  };

  return { orders, calls };
}

function installStoreMock(stores = []) {
  const byId = new Map(stores.map((store) => [String(store._id), store]));
  const calls = { findById: [] };

  Store.findById = async (id) => {
    calls.findById.push(String(id));
    return byId.get(String(id)) ?? null;
  };

  return { calls };
}

function installProductMock(products = [], options = {}) {
  const byId = new Map(products.map((product) => [String(product._id), product]));
  const calls = { updateOne: [] };

  Product.updateOne = async (filter = {}, update = {}) => {
    calls.updateOne.push({ filter, update });
    if (options.beforeUpdateOne) {
      await options.beforeUpdateOne({ filter, update, calls });
    }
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

// ---------------------------------------------------------------------------
// Authentication, role, and manager store assignment enforcement
// ---------------------------------------------------------------------------

test("HTTP store manager order endpoints enforce authentication, manager role, and active accounts", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  const admin = makeUserDoc("admin");
  const inactiveManager = makeUserDoc("store_manager", {
    assignedStoreId: store._id,
    isActive: false,
  });

  installUserMock([manager, customer, admin, inactiveManager]);
  const storeMock = installStoreMock([store]);
  const orderMock = installOrderMock([]);
  const productMock = installProductMock([]);

  const call = createHttpClient(await startTestServer(t));
  const orderId = oid();
  const endpoints = [
    ["GET", "/api/orders/store", undefined],
    ["GET", `/api/orders/store/${orderId}`, undefined],
    ["PATCH", `/api/orders/store/${orderId}/status`, { status: "confirmed" }],
  ];

  for (const [method, path, body] of endpoints) {
    const anonymous = await call(path, { method, body });
    assert.equal(anonymous.status, 401, `${method} ${path} should require auth`);
    assert.equal((await anonymous.json()).success, false);

    for (const [label, user] of [
      ["customer", customer],
      ["admin", admin],
      ["inactive manager", inactiveManager],
    ]) {
      const response = await call(path, {
        method,
        token: signAccessToken(user),
        body,
      });
      assert.equal(
        response.status,
        403,
        `${method} ${path} should reject ${label}`
      );
      assert.equal((await response.json()).success, false);
    }
  }

  // Manager tokens must not grant access to customer order endpoints.
  for (const [method, path, body] of [
    ["POST", "/api/orders", { paymentMethod: "cod", deliveryInfo: { ...VALID_DELIVERY } }],
    ["GET", "/api/orders/my", undefined],
    ["GET", `/api/orders/my/${orderId}`, undefined],
    ["POST", `/api/orders/my/${orderId}/cancel`, undefined],
  ]) {
    const response = await call(path, {
      method,
      token: signAccessToken(manager),
      body,
    });
    assert.equal(
      response.status,
      403,
      `${method} ${path} should reject store managers`
    );
  }

  assert.equal(storeMock.calls.findById.length, 0);
  assert.equal(orderMock.calls.find.length, 0);
  assert.equal(orderMock.calls.findOne.length, 0);
  assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
  assert.equal(productMock.calls.updateOne.length, 0);
});

test("HTTP store manager order endpoints reject missing assignment, missing store, inactive store, and unowned store", async (t) => {
  const call = createHttpClient(await startTestServer(t));
  const orderId = oid();
  const endpoints = [
    ["GET", "/api/orders/store", undefined],
    ["GET", `/api/orders/store/${orderId}`, undefined],
    ["PATCH", `/api/orders/store/${orderId}/status`, { status: "confirmed" }],
  ];

  // Manager account has no assigned store.
  {
    const manager = makeUserDoc("store_manager");
    installUserMock([manager]);
    const storeMock = installStoreMock([]);
    const orderMock = installOrderMock([]);
    const productMock = installProductMock([]);

    for (const [method, path, body] of endpoints) {
      const response = await call(path, {
        method,
        token: signAccessToken(manager),
        body,
      });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.match((await response.json()).message, /no assigned store/i);
    }

    assert.equal(storeMock.calls.findById.length, 0);
    assert.equal(orderMock.calls.findOne.length, 0);
    assert.equal(orderMock.calls.find.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
    assert.equal(productMock.calls.updateOne.length, 0);
  }

  // Assigned store id does not resolve to a store document.
  {
    const manager = makeUserDoc("store_manager", { assignedStoreId: oid() });
    installUserMock([manager]);
    const storeMock = installStoreMock([]);
    const orderMock = installOrderMock([]);
    const productMock = installProductMock([]);

    for (const [method, path, body] of endpoints) {
      const response = await call(path, {
        method,
        token: signAccessToken(manager),
        body,
      });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal((await response.json()).message, "Assigned store not found.");
    }

    assert.equal(storeMock.calls.findById.length, endpoints.length);
    assert.equal(orderMock.calls.findOne.length, 0);
    assert.equal(orderMock.calls.find.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
    assert.equal(productMock.calls.updateOne.length, 0);
  }

  // Assigned store is inactive.
  {
    const { manager, store } = makeManagerWithStore({ isActive: false });
    installUserMock([manager]);
    installStoreMock([store]);
    const orderMock = installOrderMock([]);
    const productMock = installProductMock([]);

    for (const [method, path, body] of endpoints) {
      const response = await call(path, {
        method,
        token: signAccessToken(manager),
        body,
      });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.match((await response.json()).message, /inactive/i);
    }

    assert.equal(orderMock.calls.findOne.length, 0);
    assert.equal(orderMock.calls.find.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
    assert.equal(productMock.calls.updateOne.length, 0);
  }

  // Store record belongs to a different manager than the authenticated user.
  {
    const manager = makeUserDoc("store_manager");
    const store = makeStore({ managerId: oid() });
    manager.assignedStoreId = store._id;
    installUserMock([manager]);
    installStoreMock([store]);
    const orderMock = installOrderMock([]);
    const productMock = installProductMock([]);

    for (const [method, path, body] of endpoints) {
      const response = await call(path, {
        method,
        token: signAccessToken(manager),
        body,
      });
      assert.equal(response.status, 403, `${method} ${path}`);
      assert.match(
        (await response.json()).message,
        /only manage orders for your assigned store/i
      );
    }

    assert.equal(orderMock.calls.findOne.length, 0);
    assert.equal(orderMock.calls.find.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
    assert.equal(productMock.calls.updateOne.length, 0);
  }
});

// ---------------------------------------------------------------------------
// Store-scoped listing and details
// ---------------------------------------------------------------------------

test("HTTP GET /api/orders/store lists only assigned-store orders newest first with pagination and status filtering", async (t) => {
  const { manager, store: storeA } = makeManagerWithStore({
    name: "Assigned Store",
  });
  const { manager: otherManager, store: storeB } = makeManagerWithStore({
    name: "Other Store",
  });
  const customer = makeUserDoc("customer");

  const orderA1 = makeOrderWithStatus("pending", {
    storeId: storeA._id,
    customerId: customer._id,
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
    items: [makeOrderItem(oid(), { quantity: 1 })],
  });
  const orderA2 = makeOrderWithStatus("confirmed", {
    storeId: storeA._id,
    customerId: customer._id,
    createdAt: new Date("2025-01-02T00:00:00.000Z"),
    items: [makeOrderItem(oid(), { quantity: 2 })],
  });
  const orderA3 = makeOrderWithStatus("pending", {
    storeId: storeA._id,
    customerId: customer._id,
    createdAt: new Date("2025-01-03T00:00:00.000Z"),
    items: [makeOrderItem(oid(), { quantity: 4 })],
  });
  const orderB = makeOrderWithStatus("pending", {
    storeId: storeB._id,
    customerId: customer._id,
    createdAt: new Date("2025-01-04T00:00:00.000Z"),
  });

  const orderMock = installOrderMock([orderA1, orderA2, orderA3, orderB]);
  const storeMock = installStoreMock([storeA, storeB]);
  installUserMock([manager, otherManager, customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  const pageOne = await call("/api/orders/store?page=1&limit=2", { token });
  assert.equal(pageOne.status, 200);
  const pageOneBody = await pageOne.json();
  assert.equal(pageOneBody.success, true);
  assert.deepEqual(
    pageOneBody.data.orders.map((order) => order.id),
    [String(orderA3._id), String(orderA2._id)]
  );
  assert.equal(
    pageOneBody.data.orders.some((order) => order.id === String(orderB._id)),
    false,
    "other stores' orders must never be listed"
  );

  const summary = pageOneBody.data.orders[0];
  assert.equal(summary.orderNumber, orderA3.orderNumber);
  assert.equal(summary.storeId, String(storeA._id));
  assert.equal(summary.storeName, "Assigned Store");
  assert.equal(summary.status, "pending");
  assert.equal(summary.paymentMethod, "cod");
  assert.equal(summary.paymentStatus, "unpaid");
  assert.equal(summary.totalAmount, orderA3.totalAmount);
  assert.equal(summary.itemCount, 4);
  assert.equal(summary.createdAt, orderA3.createdAt.toISOString());
  assert.equal(summary.deliveryInfo, undefined);
  assert.equal(summary.items, undefined);
  assert.ok(!JSON.stringify(pageOneBody).includes(VALID_DELIVERY.address));
  assert.ok(!JSON.stringify(pageOneBody).includes(orderB.orderNumber));

  assert.deepEqual(pageOneBody.data.pagination, {
    page: 1,
    limit: 2,
    total: 3,
    totalPages: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });
  assert.deepEqual(orderMock.calls.find[0], { storeId: String(storeA._id) });
  assert.deepEqual(orderMock.calls.countDocuments[0], {
    storeId: String(storeA._id),
  });
  assert.deepEqual(storeMock.calls.findById, [String(storeA._id)]);

  const pageTwo = await call("/api/orders/store?page=2&limit=2", { token });
  assert.equal(pageTwo.status, 200);
  const pageTwoBody = await pageTwo.json();
  assert.deepEqual(
    pageTwoBody.data.orders.map((order) => order.id),
    [String(orderA1._id)]
  );
  assert.equal(pageTwoBody.data.orders[0].storeName, "Assigned Store");
  assert.deepEqual(pageTwoBody.data.pagination, {
    page: 2,
    limit: 2,
    total: 3,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });

  // Optional validated status filter stays scoped to the assigned store.
  const filtered = await call(
    "/api/orders/store?status=pending&page=1&limit=10",
    { token }
  );
  assert.equal(filtered.status, 200);
  const filteredBody = await filtered.json();
  assert.deepEqual(
    filteredBody.data.orders.map((order) => order.id),
    [String(orderA3._id), String(orderA1._id)]
  );
  assert.deepEqual(filteredBody.data.pagination, {
    page: 1,
    limit: 10,
    total: 2,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.deepEqual(orderMock.calls.find.at(-1), {
    storeId: String(storeA._id),
    status: "pending",
  });
  assert.deepEqual(orderMock.calls.countDocuments.at(-1), {
    storeId: String(storeA._id),
    status: "pending",
  });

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
    "status=shipped",
    "status=",
    `storeId=${storeB._id}`,
    `managerId=${manager._id}`,
    `customerId=${customer._id}`,
    "page=1&page=2",
  ]) {
    const response = await call(`/api/orders/store?${query}`, { token });
    assert.equal(response.status, 400, `expected 400 for query ${query}`);
    assert.equal((await response.json()).success, false);
  }
  assert.equal(orderMock.calls.find.length, findCallsBefore);
  assert.equal(orderMock.calls.countDocuments.length, countCallsBefore);
});

test("HTTP GET /api/orders/store/:id returns scoped order details and hides other-store or missing orders", async (t) => {
  const { manager, store: storeA } = makeManagerWithStore({
    name: "Manager Store",
  });
  const { store: storeB } = makeManagerWithStore({ name: "Other Store" });
  const customer = makeUserDoc("customer");
  const historicalProductId = oid();

  const orderA = makeOrderDoc({
    customerId: customer._id,
    storeId: storeA._id,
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
    customerId: customer._id,
    storeId: storeB._id,
    createdAt: new Date("2025-01-05T00:00:00.000Z"),
  });

  const orderMock = installOrderMock([orderA, orderB]);
  installStoreMock([storeA, storeB]);
  const productMock = installProductMock([]);
  installUserMock([manager, customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  const own = await call(`/api/orders/store/${orderA._id}`, { token });
  assert.equal(own.status, 200);
  const ownBody = await own.json();
  assert.equal(ownBody.success, true);
  const order = ownBody.data.order;
  assert.equal(order.id, String(orderA._id));
  assert.equal(order.orderNumber, orderA.orderNumber);
  assert.equal(order.customerId, String(customer._id));
  assert.equal(order.store.id, String(storeA._id));
  assert.equal(order.store.name, "Manager Store");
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
  assert.equal(order.email, undefined);
  assert.equal(order.passwordHash, undefined);
  assert.ok(!JSON.stringify(ownBody).includes(customer.email));
  assert.deepEqual(orderMock.calls.findOne[0], {
    _id: String(orderA._id),
    storeId: String(storeA._id),
  });

  const otherStoreOrder = await call(`/api/orders/store/${orderB._id}`, {
    token,
  });
  assert.equal(otherStoreOrder.status, 404);
  const otherStorePayload = await otherStoreOrder.json();
  assert.equal(otherStorePayload.success, false);
  assert.equal(otherStorePayload.message, "Order not found.");
  assert.ok(!JSON.stringify(otherStorePayload).includes(orderB.orderNumber));
  assert.deepEqual(orderMock.calls.findOne[1], {
    _id: String(orderB._id),
    storeId: String(storeA._id),
  });

  const missing = await call(`/api/orders/store/${oid()}`, { token });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).message, "Order not found.");

  // Client-supplied storeId query parameters are never trusted for scoping.
  const foreignOverride = await call(
    `/api/orders/store/${orderB._id}?storeId=${storeA._id}`,
    { token }
  );
  assert.equal(foreignOverride.status, 404);
  const ownWithForeignQuery = await call(
    `/api/orders/store/${orderA._id}?storeId=${storeB._id}`,
    { token }
  );
  assert.equal(ownWithForeignQuery.status, 200);
  assert.equal(
    (await ownWithForeignQuery.json()).data.order.id,
    String(orderA._id)
  );

  const findOneCallsBefore = orderMock.calls.findOne.length;
  for (const badId of ["not-an-object-id", "123", "zzzzzzzzzzzzzzzzzzzzzzzz"]) {
    const response = await call(`/api/orders/store/${badId}`, { token });
    assert.equal(response.status, 400, `expected 400 for id ${badId}`);
    assert.equal((await response.json()).success, false);
  }
  assert.equal(orderMock.calls.findOne.length, findOneCallsBefore);
  assert.equal(productMock.calls.updateOne.length, 0);
});

test("HTTP PATCH store manager status cannot modify another store's order", async (t) => {
  const { manager, store: storeA } = makeManagerWithStore();
  const { store: storeB } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  const product = makeProduct(storeB._id, { stock: 5 });
  const orderB = makeOrderWithStatus("pending", {
    storeId: storeB._id,
    customerId: customer._id,
    items: [makeOrderItem(product._id, { quantity: 2 })],
  });

  const orderMock = installOrderMock([orderB]);
  const productMock = installProductMock([product]);
  installStoreMock([storeA, storeB]);
  installUserMock([manager, customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  for (const targetStatus of ["confirmed", "cancelled"]) {
    const response = await call(`/api/orders/store/${orderB._id}/status`, {
      method: "PATCH",
      token,
      body: { status: targetStatus },
    });
    assert.equal(response.status, 404, `target status ${targetStatus}`);
    assert.equal((await response.json()).message, "Order not found.");
  }

  assert.equal(orderB.status, "pending");
  assert.equal(orderB.statusHistory.length, 1);
  assert.equal(product.stock, 5);
  assert.equal(orderMock.calls.findOne.length, 2);
  for (const filter of orderMock.calls.findOne) {
    assert.deepEqual(filter, {
      _id: String(orderB._id),
      storeId: String(storeA._id),
    });
  }
  assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
  assert.equal(orderMock.calls.updateOne.length, 0);
  assert.equal(productMock.calls.updateOne.length, 0);
});

// ---------------------------------------------------------------------------
// Valid workflow transitions and status history
// ---------------------------------------------------------------------------

test("HTTP PATCH store manager status applies each valid workflow transition and records manager status history", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  installUserMock([manager, customer]);
  installStoreMock([store]);
  const productMock = installProductMock([]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  const transitions = [
    ["pending", "confirmed"],
    ["confirmed", "ready_for_delivery"],
    ["ready_for_delivery", "out_for_delivery"],
    ["out_for_delivery", "delivered"],
  ];

  for (const [from, to] of transitions) {
    const order = makeOrderWithStatus(from, {
      storeId: store._id,
      customerId: customer._id,
    });
    const historyBefore = order.statusHistory.length;
    const totalBefore = order.totalAmount;
    const orderMock = installOrderMock([order]);

    const startedAt = Date.now();
    const response = await call(`/api/orders/store/${order._id}/status`, {
      method: "PATCH",
      token,
      body: { status: to },
    });
    const finishedAt = Date.now();

    assert.equal(response.status, 200, `${from} -> ${to}`);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.message, "Order status updated successfully.");

    const updated = body.data.order;
    assert.equal(updated.id, String(order._id));
    assert.equal(updated.status, to);
    assert.equal(updated.store.id, String(store._id));
    assert.equal(updated.totalAmount, totalBefore);
    assert.equal(updated.statusHistory.length, historyBefore + 1);

    const latest = updated.statusHistory[updated.statusHistory.length - 1];
    assert.equal(latest.status, to);
    assert.ok(latest.note, `missing manager note for ${to}`);
    assert.match(latest.note, /store manager/i);
    const changedAt = new Date(latest.changedAt).getTime();
    assert.ok(
      changedAt >= startedAt && changedAt <= finishedAt,
      `status history timestamp for ${to} must be a server timestamp`
    );

    assert.equal(order.status, to);
    assert.equal(order.statusHistory.length, historyBefore + 1);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 1);
    const updateCall = orderMock.calls.findOneAndUpdate[0];
    assert.deepEqual(updateCall.filter, {
      _id: String(order._id),
      storeId: String(store._id),
      status: from,
    });
    assert.equal(updateCall.update.$set.status, to);
    assert.equal(updateCall.update.$push.statusHistory.status, to);
    assert.ok(updateCall.update.$push.statusHistory.changedAt instanceof Date);
    assert.match(updateCall.update.$push.statusHistory.note, /store manager/i);
    assert.equal(updateCall.options.new, true);
    assert.equal(updateCall.options.runValidators, true);
    assert.equal(orderMock.calls.updateOne.length, 0);
  }

  assert.equal(productMock.calls.updateOne.length, 0);
});

// ---------------------------------------------------------------------------
// Cancellation and stock restoration
// ---------------------------------------------------------------------------

test("HTTP store manager cancellation of pending and confirmed orders restores snapshot stock", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  installUserMock([manager, customer]);
  installStoreMock([store]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  for (const from of ["pending", "confirmed"]) {
    const productOne = makeProduct(store._id, {
      name: "Product One",
      stock: 8,
    });
    const productTwo = makeProduct(store._id, {
      name: "Product Two",
      stock: 2,
    });
    const order = makeOrderWithStatus(from, {
      storeId: store._id,
      customerId: customer._id,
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
    const historyBefore = order.statusHistory.length;
    const orderMock = installOrderMock([order]);
    const productMock = installProductMock([productOne, productTwo]);

    const response = await call(`/api/orders/store/${order._id}/status`, {
      method: "PATCH",
      token,
      body: { status: "cancelled" },
    });

    assert.equal(response.status, 200, `cancel from ${from}`);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.message, "Order status updated successfully.");

    const cancelled = body.data.order;
    assert.equal(cancelled.id, String(order._id));
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.store.id, String(store._id));
    assert.equal(cancelled.totalAmount, order.totalAmount);
    assert.equal(cancelled.statusHistory.length, historyBefore + 1);

    const latest = cancelled.statusHistory[cancelled.statusHistory.length - 1];
    assert.equal(latest.status, "cancelled");
    assert.match(latest.note, /cancelled/i);
    assert.match(latest.note, /store manager/i);

    assert.equal(order.status, "cancelled");
    assert.equal(order.statusHistory.length, historyBefore + 1);
    assert.equal(productOne.stock, 10);
    assert.equal(productTwo.stock, 5);

    assert.equal(productMock.calls.updateOne.length, 2);
    assert.deepEqual(productMock.calls.updateOne[0].filter, {
      _id: String(productOne._id),
    });
    assert.equal(productMock.calls.updateOne[0].update.$inc.stock, 2);
    assert.deepEqual(productMock.calls.updateOne[1].filter, {
      _id: String(productTwo._id),
    });
    assert.equal(productMock.calls.updateOne[1].update.$inc.stock, 3);

    assert.equal(orderMock.calls.findOneAndUpdate.length, 1);
    assert.equal(orderMock.calls.findOneAndUpdate[0].filter.status, from);
    assert.equal(
      orderMock.calls.findOneAndUpdate[0].filter.storeId,
      String(store._id)
    );
    assert.equal(
      orderMock.calls.findOneAndUpdate[0].update.$set.status,
      "cancelled"
    );
    assert.equal(orderMock.calls.updateOne.length, 0);
  }
});

test("HTTP store manager cancellation handles missing products safely", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  const productOne = makeProduct(store._id, { stock: 5 });
  const missingProductId = oid();
  const productThree = makeProduct(store._id, { stock: 1 });
  const order = makeOrderWithStatus("pending", {
    storeId: store._id,
    customerId: customer._id,
    items: [
      makeOrderItem(productOne._id, { quantity: 2 }),
      makeOrderItem(missingProductId, { quantity: 3 }),
      makeOrderItem(productThree._id, { quantity: 1 }),
    ],
  });

  const orderMock = installOrderMock([order]);
  const productMock = installProductMock([productOne, productThree]);
  installStoreMock([store]);
  installUserMock([manager, customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  const response = await call(`/api/orders/store/${order._id}/status`, {
    method: "PATCH",
    token,
    body: { status: "cancelled" },
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.order.status, "cancelled");
  assert.equal(order.status, "cancelled");
  assert.equal(order.statusHistory.length, 2);
  assert.equal(productOne.stock, 7);
  assert.equal(productThree.stock, 2);
  assert.equal(productMock.calls.updateOne.length, 3);
  assert.equal(
    String(productMock.calls.updateOne[1].filter._id),
    String(missingProductId)
  );
  assert.equal(productMock.calls.updateOne[1].update.$inc.stock, 3);
  assert.equal(orderMock.calls.updateOne.length, 0, "missing product must not roll back cancellation");
});

test("HTTP store manager repeated and concurrent cancellation restores stock at most once", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  installUserMock([manager, customer]);
  installStoreMock([store]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  function makeFixture() {
    const productOne = makeProduct(store._id, { stock: 8 });
    const productTwo = makeProduct(store._id, { stock: 2 });
    const order = makeOrderWithStatus("pending", {
      storeId: store._id,
      customerId: customer._id,
      items: [
        makeOrderItem(productOne._id, { quantity: 2 }),
        makeOrderItem(productTwo._id, { quantity: 3 }),
      ],
    });
    return {
      order,
      productOne,
      productTwo,
      orderMock: installOrderMock([order]),
      productMock: installProductMock([productOne, productTwo]),
    };
  }

  // Sequential repeated cancellation.
  {
    const fixture = makeFixture();
    const first = await call(`/api/orders/store/${fixture.order._id}/status`, {
      method: "PATCH",
      token,
      body: { status: "cancelled" },
    });
    assert.equal(first.status, 200);

    const second = await call(`/api/orders/store/${fixture.order._id}/status`, {
      method: "PATCH",
      token,
      body: { status: "cancelled" },
    });
    assert.equal(second.status, 409);
    assert.match((await second.json()).message, /invalid status transition/i);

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
      call(`/api/orders/store/${fixture.order._id}/status`, {
        method: "PATCH",
        token,
        body: { status: "cancelled" },
      }),
      call(`/api/orders/store/${fixture.order._id}/status`, {
        method: "PATCH",
        token,
        body: { status: "cancelled" },
      }),
    ]);

    assert.deepEqual(
      [responseOne.status, responseTwo.status].sort((a, b) => a - b),
      [200, 409]
    );
    const bodies = await Promise.all([responseOne.json(), responseTwo.json()]);
    const failed = bodies.find((body) => body.success === false);
    assert.ok(failed);
    assert.match(failed.message, /invalid status transition|status changed before/i);

    assert.equal(fixture.order.status, "cancelled");
    assert.equal(fixture.order.statusHistory.length, 2);
    assert.equal(fixture.productOne.stock, 10);
    assert.equal(fixture.productTwo.stock, 5);
    assert.equal(fixture.productMock.calls.updateOne.length, 2);
  }
});

// ---------------------------------------------------------------------------
// Invalid transitions, validation, and error handling
// ---------------------------------------------------------------------------

test("HTTP store manager rejects invalid status transitions with 409 without changing order or stock", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  installUserMock([manager, customer]);
  installStoreMock([store]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  const invalidTransitions = [
    ["pending", "ready_for_delivery"],
    ["pending", "out_for_delivery"],
    ["pending", "delivered"],
    ["pending", "pending"],
    ["confirmed", "pending"],
    ["confirmed", "out_for_delivery"],
    ["confirmed", "delivered"],
    ["confirmed", "confirmed"],
    ["ready_for_delivery", "pending"],
    ["ready_for_delivery", "confirmed"],
    ["ready_for_delivery", "cancelled"],
    ["ready_for_delivery", "delivered"],
    ["ready_for_delivery", "ready_for_delivery"],
    ["out_for_delivery", "pending"],
    ["out_for_delivery", "confirmed"],
    ["out_for_delivery", "ready_for_delivery"],
    ["out_for_delivery", "cancelled"],
    ["out_for_delivery", "out_for_delivery"],
    ["delivered", "pending"],
    ["delivered", "confirmed"],
    ["delivered", "ready_for_delivery"],
    ["delivered", "out_for_delivery"],
    ["delivered", "cancelled"],
    ["delivered", "delivered"],
    ["cancelled", "pending"],
    ["cancelled", "confirmed"],
    ["cancelled", "ready_for_delivery"],
    ["cancelled", "out_for_delivery"],
    ["cancelled", "delivered"],
    ["cancelled", "cancelled"],
  ];

  for (const [from, to] of invalidTransitions) {
    const product = makeProduct(store._id, { stock: 7 });
    const order = makeOrderWithStatus(from, {
      storeId: store._id,
      customerId: customer._id,
      items: [makeOrderItem(product._id, { quantity: 2 })],
    });
    const historyBefore = snapshotHistory(order);
    const orderMock = installOrderMock([order]);
    const productMock = installProductMock([product]);

    const response = await call(`/api/orders/store/${order._id}/status`, {
      method: "PATCH",
      token,
      body: { status: to },
    });

    assert.equal(response.status, 409, `${from} -> ${to} should be 409`);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.match(payload.message, /invalid status transition/i);

    assert.equal(order.status, from);
    assert.deepEqual(snapshotHistory(order), historyBefore);
    assert.equal(product.stock, 7);
    assert.equal(productMock.calls.updateOne.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
  }

  // If the atomic guard loses a race, return 409 and never restore stock.
  {
    const product = makeProduct(store._id, { stock: 7 });
    const order = makeOrderWithStatus("pending", {
      storeId: store._id,
      customerId: customer._id,
      items: [makeOrderItem(product._id, { quantity: 2 })],
    });
    const orderMock = installOrderMock([order]);
    const productMock = installProductMock([product]);

    Order.findOneAndUpdate = async (filter, update, options) => {
      orderMock.calls.findOneAndUpdate.push({ filter, update, options });
      return null;
    };

    const response = await call(`/api/orders/store/${order._id}/status`, {
      method: "PATCH",
      token,
      body: { status: "cancelled" },
    });

    assert.equal(response.status, 409);
    assert.match((await response.json()).message, /status changed before/i);
    assert.equal(order.status, "pending");
    assert.equal(order.statusHistory.length, 1);
    assert.equal(product.stock, 7);
    assert.equal(productMock.calls.updateOne.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 1);
  }
});

test("HTTP store manager status endpoint validates order ids, whitelisted fields, and supported statuses", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  const otherStore = makeStore({ managerId: oid() });
  installUserMock([manager, customer]);
  const storeMock = installStoreMock([store, otherStore]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  // Invalid order ids are rejected before any order or store lookup.
  {
    const orderMock = installOrderMock([]);
    const productMock = installProductMock([]);

    for (const badId of ["not-an-object-id", "123", "zzzzzzzzzzzzzzzzzzzzzzzz"]) {
      const statusResponse = await call(
        `/api/orders/store/${badId}/status`,
        {
          method: "PATCH",
          token,
          body: { status: "confirmed" },
        }
      );
      assert.equal(statusResponse.status, 400, `status id ${badId}`);
      assert.equal((await statusResponse.json()).success, false);

      const detailResponse = await call(`/api/orders/store/${badId}`, {
        token,
      });
      assert.equal(detailResponse.status, 400, `detail id ${badId}`);
      assert.equal((await detailResponse.json()).success, false);
    }

    assert.equal(orderMock.calls.findOne.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
    assert.equal(productMock.calls.updateOne.length, 0);
    assert.equal(storeMock.calls.findById.length, 0);
  }

  // Unknown body fields, including client-supplied ownership, financial,
  // item, history, and timestamp data, are rejected with 400.
  {
    const product = makeProduct(store._id, { stock: 7 });
    const order = makeOrderWithStatus("pending", {
      storeId: store._id,
      customerId: customer._id,
      items: [makeOrderItem(product._id, { quantity: 2 })],
    });
    const orderMock = installOrderMock([order]);
    const productMock = installProductMock([product]);

    const forbiddenFields = [
      ["storeId", String(otherStore._id)],
      ["managerId", String(manager._id)],
      ["customerId", String(customer._id)],
      ["paymentStatus", "paid"],
      ["paymentMethod", "stripe"],
      ["totalAmount", 1],
      ["subtotal", 1],
      ["discountAmount", 0],
      ["deliveryFee", 0],
      ["items", []],
      [
        "statusHistory",
        [
          {
            status: "delivered",
            changedAt: new Date().toISOString(),
            note: "fake",
          },
        ],
      ],
      ["changedAt", new Date().toISOString()],
      ["note", "fake"],
      ["orderNumber", "GB-20250101-ABCDEF12"],
      ["transactionId", "fake"],
      ["paidAt", new Date().toISOString()],
      ["role", "admin"],
      ["unexpectedField", "x"],
    ];

    for (const [field, value] of forbiddenFields) {
      const response = await call(`/api/orders/store/${order._id}/status`, {
        method: "PATCH",
        token,
        body: { status: "confirmed", [field]: value },
      });
      assert.equal(response.status, 400, `expected 400 for client field ${field}`);
      const payload = await response.json();
      assert.equal(payload.success, false);
      assert.match(payload.message, new RegExp(field));
    }

    const ownershipOnly = await call(
      `/api/orders/store/${order._id}/status`,
      {
        method: "PATCH",
        token,
        body: { storeId: String(otherStore._id) },
      }
    );
    assert.equal(ownershipOnly.status, 400);
    assert.match((await ownershipOnly.json()).message, /storeId/);

    const invalidStatusBodies = [
      {},
      { status: "" },
      { status: null },
      { status: 123 },
      { status: "shipped" },
      { status: "PENDING" },
      { status: ["pending"] },
      { status: { value: "pending" } },
      { status: "pending " },
    ];

    for (const body of invalidStatusBodies) {
      const response = await call(`/api/orders/store/${order._id}/status`, {
        method: "PATCH",
        token,
        body,
      });
      assert.equal(
        response.status,
        400,
        `expected 400 for body ${JSON.stringify(body)}`
      );
      const payload = await response.json();
      assert.equal(payload.success, false);
      assert.match(payload.message, /status/i);
    }

    assert.equal(order.status, "pending");
    assert.equal(order.statusHistory.length, 1);
    assert.equal(product.stock, 7);
    assert.equal(orderMock.calls.findOne.length, 0);
    assert.equal(orderMock.calls.findOneAndUpdate.length, 0);
    assert.equal(productMock.calls.updateOne.length, 0);
  }
});

test("HTTP store manager cancellation rolls back partial stock restoration and order status on failure", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  installUserMock([manager, customer]);
  installStoreMock([store]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  for (const from of ["pending", "confirmed"]) {
    const productOne = makeProduct(store._id, {
      name: "Product One",
      stock: 8,
    });
    const productTwo = makeProduct(store._id, {
      name: "Product Two",
      stock: 2,
    });
    const order = makeOrderWithStatus(from, {
      storeId: store._id,
      customerId: customer._id,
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
    const historyBefore = snapshotHistory(order);
    const orderMock = installOrderMock([order]);
    const productMock = installProductMock([productOne, productTwo], {
      beforeUpdateOne({ filter, update }) {
        if (
          String(filter._id) === String(productTwo._id) &&
          update.$inc?.stock === 3
        ) {
          throw new Error("simulated stock restoration failure");
        }
      },
    });

    const response = await call(`/api/orders/store/${order._id}/status`, {
      method: "PATCH",
      token,
      body: { status: "cancelled" },
    });

    assert.equal(response.status, 500, `expected rollback 500 for ${from}`);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.equal(payload.message, "Unable to complete the order request.");
    assert.ok(!JSON.stringify(payload).includes("simulated"));
    assert.ok(!JSON.stringify(payload).includes("stack"));

    assert.equal(order.status, from, "order status must revert");
    assert.deepEqual(snapshotHistory(order), historyBefore);
    assert.equal(productOne.stock, 8, "first restoration must be compensated");
    assert.equal(productTwo.stock, 2);

    assert.equal(productMock.calls.updateOne.length, 3);
    assert.equal(
      String(productMock.calls.updateOne[0].filter._id),
      String(productOne._id)
    );
    assert.equal(productMock.calls.updateOne[0].update.$inc.stock, 2);
    assert.equal(
      String(productMock.calls.updateOne[1].filter._id),
      String(productTwo._id)
    );
    assert.equal(productMock.calls.updateOne[1].update.$inc.stock, 3);
    assert.equal(
      String(productMock.calls.updateOne[2].filter._id),
      String(productOne._id)
    );
    assert.equal(productMock.calls.updateOne[2].update.$inc.stock, -2);

    assert.equal(orderMock.calls.updateOne.length, 1);
    const rollback = orderMock.calls.updateOne[0];
    assert.deepEqual(rollback.filter, {
      _id: String(order._id),
      storeId: String(store._id),
      status: "cancelled",
    });
    assert.equal(rollback.update.$set.status, from);
    assert.equal(rollback.update.$pull.statusHistory.status, "cancelled");
    assert.ok(rollback.update.$pull.statusHistory.changedAt instanceof Date);
  }
});

test("HTTP store manager endpoints map unexpected database failures to safe generic 500 responses", async (t) => {
  const { manager, store } = makeManagerWithStore();
  const customer = makeUserDoc("customer");
  installUserMock([manager, customer]);
  installStoreMock([store]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(manager);

  // Listing failure.
  {
    installOrderMock([]);
    Order.find = () => {
      throw new Error("secret database stack details");
    };
    const response = await call("/api/orders/store", { token });
    assert.equal(response.status, 500);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.equal(payload.message, "Unable to complete the order request.");
    assert.ok(!JSON.stringify(payload).includes("secret"));
    assert.ok(!JSON.stringify(payload).includes("stack"));
  }

  // Detail failure.
  {
    installOrderMock([]);
    Order.findOne = async () => {
      throw new Error("secret find failure");
    };
    const response = await call(`/api/orders/store/${oid()}`, { token });
    assert.equal(response.status, 500);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.equal(payload.message, "Unable to complete the order request.");
    assert.ok(!JSON.stringify(payload).includes("secret"));
  }

  // Status update failure after lookup: no stock restoration is triggered.
  {
    const product = makeProduct(store._id, { stock: 7 });
    const order = makeOrderWithStatus("pending", {
      storeId: store._id,
      customerId: customer._id,
      items: [makeOrderItem(product._id, { quantity: 2 })],
    });
    installOrderMock([order]);
    const productMock = installProductMock([product]);
    Order.findOneAndUpdate = async () => {
      throw new Error("secret update failure");
    };

    const response = await call(`/api/orders/store/${order._id}/status`, {
      method: "PATCH",
      token,
      body: { status: "cancelled" },
    });
    assert.equal(response.status, 500);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.equal(payload.message, "Unable to complete the order request.");
    assert.ok(!JSON.stringify(payload).includes("secret"));
    assert.equal(order.status, "pending");
    assert.equal(order.statusHistory.length, 1);
    assert.equal(product.stock, 7);
    assert.equal(productMock.calls.updateOne.length, 0);
  }

  // Store lookup failure.
  {
    Store.findById = async () => {
      throw new Error("secret store failure");
    };
    const response = await call("/api/orders/store", { token });
    assert.equal(response.status, 500);
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.equal(payload.message, "Unable to complete the order request.");
    assert.ok(!JSON.stringify(payload).includes("secret"));
  }
});
