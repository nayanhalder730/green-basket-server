import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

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
import { signAccessToken } from "../src/lib/jwt.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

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

const CUSTOMER_SUMMARY_PROJECTION = "name email phone isActive";
const FORBIDDEN_RESPONSE_KEYS = new Set([
  "_id",
  "__v",
  "password",
  "passwordHash",
  "refreshTokens",
  "recentRefreshRotations",
  "googleId",
  "tokenHash",
  "replacedByTokenHash",
  "accessToken",
  "refreshToken",
  "access_token",
  "refresh_token",
  "jwtSecret",
  "authProvider",
]);

const WRITE_METHODS = Object.freeze([
  "create",
  "insertMany",
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "findByIdAndUpdate",
  "findOneAndReplace",
  "findOneAndDelete",
  "findByIdAndDelete",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "bulkWrite",
]);

const writeSpyTargets = [
  { name: "Order", model: Order },
  { name: "Product", model: Product },
  { name: "Cart", model: Cart },
  { name: "Store", model: Store },
  { name: "User", model: User },
];

const originals = {
  orderFind: Order.find,
  orderFindById: Order.findById,
  orderCountDocuments: Order.countDocuments,
  storeFind: Store.find,
  storeFindById: Store.findById,
  userFind: User.find,
  userFindById: User.findById,
};

const originalWrites = [];
for (const target of writeSpyTargets) {
  for (const method of WRITE_METHODS) {
    if (typeof target.model[method] === "function") {
      originalWrites.push({
        name: target.name,
        model: target.model,
        method,
        fn: target.model[method],
      });
    }
  }
}

test.afterEach(() => {
  Order.find = originals.orderFind;
  Order.findById = originals.orderFindById;
  Order.countDocuments = originals.orderCountDocuments;
  Store.find = originals.storeFind;
  Store.findById = originals.storeFindById;
  User.find = originals.userFind;
  User.findById = originals.userFindById;

  for (const entry of originalWrites) {
    entry.model[entry.method] = entry.fn;
  }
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

function makeUserDoc(role, overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new User({
    _id: oid(),
    name: "Test User",
    email: `${role}-${suffix}@example.com`,
    phone: "+8801712345678",
    authProvider: "local",
    role,
    isActive: true,
    assignedStoreId: null,
    ...overrides,
  });
}

/**
 * Attach realistic sensitive fields to an in-memory User document so tests can
 * prove that admin order responses never serialize them.
 */
function withSensitiveAuthFields(user) {
  user.passwordHash = "$2b$10$SUPERSECRETPASSWORDHASHVALUE";
  user.googleId = `google-secret-id-${String(user._id)}`;
  user.refreshTokens = [
    {
      tokenHash: `refresh-token-hash-secret-${String(user._id)}`,
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
    },
  ];
  user.recentRefreshRotations = [
    {
      tokenHash: `rotated-token-hash-secret-${String(user._id)}`,
      replacedByTokenHash: `replaced-token-hash-secret-${String(user._id)}`,
      rotatedAt: new Date("2025-01-01T00:00:00.000Z"),
    },
  ];
  return user;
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
  doc.updatedAt = hasOwn(overrides, "updatedAt")
    ? overrides.updatedAt
    : createdAt;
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

function assertNoForbiddenKeys(value, path = "$") {
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertNoForbiddenKeys(entry, `${path}[${index}]`)
    );
    return;
  }

  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      assert.ok(
        !FORBIDDEN_RESPONSE_KEYS.has(key),
        `Unexpected forbidden response key "${key}" at ${path}.${key}`
      );
      assertNoForbiddenKeys(child, `${path}.${key}`);
    }
  }
}

function assertNoSecretValues(payload, secrets) {
  const text = JSON.stringify(payload);

  for (const secret of secrets) {
    assert.ok(
      !text.includes(secret),
      `Response leaked sensitive value: ${secret}`
    );
  }
}

function sensitiveSecretsFor(users) {
  return users.flatMap((user) => [
    "$2b$10$SUPERSECRETPASSWORDHASHVALUE",
    `google-secret-id-${String(user._id)}`,
    `refresh-token-hash-secret-${String(user._id)}`,
    `rotated-token-hash-secret-${String(user._id)}`,
    `replaced-token-hash-secret-${String(user._id)}`,
  ]);
}

function expectedCustomerSummary(user) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    phone: user.phone ?? null,
    isActive: user.isActive,
  };
}

function expectedStoreSummary(store) {
  return {
    id: String(store._id),
    name: store.name,
    slug: store.slug,
    logo: store.logo ?? null,
    isActive: store.isActive,
  };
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
    if (key === "paymentStatus") {
      if (doc.paymentStatus !== expected) return false;
      continue;
    }
    if (key === "paymentMethod") {
      if (doc.paymentMethod !== expected) return false;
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

function installOrderMock(initialOrders = [], options = {}) {
  const orders = [...initialOrders];
  const calls = {
    find: [],
    findById: [],
    countDocuments: [],
    sort: [],
    skip: [],
    limit: [],
  };

  Order.findById = async (id) => {
    calls.findById.push(String(id));
    if (options.beforeFindById) {
      await options.beforeFindById(id);
    }
    return (
      orders.find((doc) => String(doc._id) === String(id)) ?? null
    );
  };

  Order.find = (filter = {}) => {
    calls.find.push(filter);
    if (options.beforeFind) {
      options.beforeFind(filter);
    }

    const results = orders.filter((doc) => matchesOrderFilter(doc, filter));
    let sortSpec = null;
    let skipCount = 0;
    let limitCount = null;

    const query = {
      sort(spec) {
        sortSpec = spec;
        calls.sort.push(spec);
        return query;
      },
      skip(count) {
        skipCount = count;
        calls.skip.push(count);
        return query;
      },
      limit(count) {
        limitCount = count;
        calls.limit.push(count);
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

  return { orders, calls };
}

function installStoreMock(stores = [], options = {}) {
  const byId = new Map(stores.map((store) => [String(store._id), store]));
  const calls = { findById: [], find: [] };

  Store.findById = async (id) => {
    calls.findById.push(String(id));
    if (options.beforeFindById) {
      await options.beforeFindById(id);
    }
    return byId.get(String(id)) ?? null;
  };

  Store.find = async (filter = {}) => {
    calls.find.push(filter);
    if (options.beforeFind) {
      await options.beforeFind(filter);
    }

    if (Object.keys(filter).length === 0) {
      return [...stores];
    }

    const inIds = filter?._id?.$in;
    if (!Array.isArray(inIds)) {
      throw new Error("Unsupported store filter in test mock.");
    }
    const wanted = new Set(inIds.map(String));
    return stores.filter((store) => wanted.has(String(store._id)));
  };

  return { calls, stores };
}

function installUserMock(users = [], options = {}) {
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const calls = { findById: [], find: [] };

  User.findById = async (id, projection) => {
    calls.findById.push({ id: String(id), projection });
    if (options.beforeFindById) {
      await options.beforeFindById(id, projection);
    }
    return byId.get(String(id)) ?? null;
  };

  User.find = async (filter = {}, projection) => {
    calls.find.push({ filter, projection });
    if (options.beforeFind) {
      await options.beforeFind(filter, projection);
    }

    const inIds = filter?._id?.$in;
    if (!Array.isArray(inIds)) {
      throw new Error("Unsupported user filter in test mock.");
    }
    const wanted = new Set(inIds.map(String));
    return users.filter((user) => wanted.has(String(user._id)));
  };

  return { calls };
}

function installWriteSpies() {
  const calls = [];

  for (const target of writeSpyTargets) {
    for (const method of WRITE_METHODS) {
      if (typeof target.model[method] !== "function") continue;
      target.model[method] = async (...args) => {
        calls.push({ model: target.name, method, args });
        throw new Error(
          `Unexpected ${target.name}.${method} write during read-only admin request.`
        );
      };
    }
  }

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
  return (path, { method = "GET", token, body, headers = {} } = {}) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(token ? { Cookie: `gb_access_token=${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

// ---------------------------------------------------------------------------
// Authorization enforcement
// ---------------------------------------------------------------------------

test("HTTP admin order endpoints enforce authentication, active admin role, and ignore client-supplied role hints", async (t) => {
  const admin = makeUserDoc("admin");
  const customer = makeUserDoc("customer");
  const manager = makeUserDoc("store_manager");
  const inactiveAdmin = makeUserDoc("admin", { isActive: false });
  const order = makeOrderDoc();

  installUserMock([admin, customer, manager, inactiveAdmin]);
  const storeMock = installStoreMock([]);
  const orderMock = installOrderMock([order]);
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const endpoints = [
    ["GET", "/api/admin/orders"],
    ["GET", `/api/admin/orders/${order._id}`],
  ];

  for (const [method, path] of endpoints) {
    const anonymous = await call(path, { method });
    assert.equal(anonymous.status, 401, `${method} ${path} should require auth`);
    assert.equal((await anonymous.json()).success, false);

    for (const [label, user] of [
      ["customer", customer],
      ["store manager", manager],
      ["inactive admin", inactiveAdmin],
    ]) {
      const response = await call(path, {
        method,
        token: signAccessToken(user),
      });
      assert.equal(
        response.status,
        403,
        `${method} ${path} should reject ${label}`
      );
      assert.equal((await response.json()).success, false);
    }
  }

  // Client-supplied role/identity hints must never bypass DB-backed role checks.
  const spoofedList = await call(
    "/api/admin/orders?role=admin&userId=000000000000000000000000",
    {
      token: signAccessToken(customer),
      headers: { "x-user-role": "admin" },
    }
  );
  assert.equal(spoofedList.status, 403);

  const spoofedDetail = await call(
    `/api/admin/orders/${order._id}?role=admin`,
    {
      token: signAccessToken(manager),
      headers: { "x-user-role": "admin" },
    }
  );
  assert.equal(spoofedDetail.status, 403);

  // No protected order, store, or customer list reads occurred for denied calls.
  assert.equal(orderMock.calls.find.length, 0);
  assert.equal(orderMock.calls.findById.length, 0);
  assert.equal(orderMock.calls.countDocuments.length, 0);
  assert.equal(storeMock.calls.find.length, 0);
  assert.equal(storeMock.calls.findById.length, 0);
  assert.equal(writeCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Admin order list
// ---------------------------------------------------------------------------

test("HTTP GET /api/admin/orders lists orders across all stores newest first with pagination and safe summaries", async (t) => {
  const storeA = makeStore({ name: "Store Alpha", logo: "https://example.com/a.png" });
  const storeB = makeStore({ name: "Store Beta" });
  const storeC = makeStore({ name: "Store Gamma" });
  const admin = makeUserDoc("admin", { assignedStoreId: storeA._id });
  const customerOne = withSensitiveAuthFields(
    makeUserDoc("customer", {
      name: "Customer One",
      phone: "+8801711111111",
    })
  );
  const customerTwo = withSensitiveAuthFields(
    makeUserDoc("customer", {
      name: "Customer Two",
      phone: "+8801722222222",
    })
  );

  const orderOne = makeOrderDoc({
    orderNumber: "GB-20250101-00000001",
    storeId: storeA._id,
    customerId: customerOne._id,
    status: ORDER_STATUSES.PENDING,
    paymentMethod: PAYMENT_METHODS.COD,
    paymentStatus: PAYMENT_STATUSES.UNPAID,
    createdAt: new Date("2025-01-01T00:00:00.000Z"),
  });
  const orderTwo = makeOrderDoc({
    orderNumber: "GB-20250101-00000002",
    storeId: storeB._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.CONFIRMED,
    paymentMethod: PAYMENT_METHODS.COD,
    paymentStatus: PAYMENT_STATUSES.UNPAID,
    createdAt: new Date("2025-01-02T00:00:00.000Z"),
  });
  const orderThree = makeOrderDoc({
    orderNumber: "GB-20250101-00000003",
    storeId: storeC._id,
    customerId: customerOne._id,
    status: ORDER_STATUSES.DELIVERED,
    paymentMethod: PAYMENT_METHODS.COD,
    paymentStatus: PAYMENT_STATUSES.PAID,
    transactionId: "txn-three",
    paidAt: new Date("2025-01-03T05:00:00.000Z"),
    createdAt: new Date("2025-01-03T00:00:00.000Z"),
  });
  const orderFour = makeOrderDoc({
    orderNumber: "GB-20250101-00000004",
    storeId: storeA._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.CANCELLED,
    paymentMethod: PAYMENT_METHODS.COD,
    paymentStatus: PAYMENT_STATUSES.REFUNDED,
    createdAt: new Date("2025-01-04T00:00:00.000Z"),
  });
  const orderFive = makeOrderDoc({
    orderNumber: "GB-20250101-00000005",
    storeId: storeB._id,
    customerId: customerOne._id,
    status: ORDER_STATUSES.OUT_FOR_DELIVERY,
    paymentMethod: PAYMENT_METHODS.STRIPE,
    paymentStatus: PAYMENT_STATUSES.PAID,
    transactionId: "txn-five",
    paidAt: new Date("2025-01-05T06:00:00.000Z"),
    createdAt: new Date("2025-01-05T00:00:00.000Z"),
  });

  // Deliberately unsorted input to prove the database sort is requested.
  const orderMock = installOrderMock([
    orderThree,
    orderOne,
    orderFive,
    orderTwo,
    orderFour,
  ]);
  const storeMock = installStoreMock([storeA, storeB, storeC]);
  const userMock = installUserMock([admin, customerOne, customerTwo]);
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  // Page 1 of 2 per page.
  const pageOneResponse = await call("/api/admin/orders?page=1&limit=2", {
    token,
  });
  assert.equal(pageOneResponse.status, 200);
  const pageOneBody = await pageOneResponse.json();
  assert.equal(pageOneBody.success, true);
  assert.deepEqual(
    pageOneBody.data.orders.map((order) => order.id),
    [String(orderFive._id), String(orderFour._id)]
  );
  assert.deepEqual(pageOneBody.data.pagination, {
    page: 1,
    limit: 2,
    total: 5,
    totalPages: 3,
    hasNextPage: true,
    hasPreviousPage: false,
  });

  // Admin assigned to Store Alpha still sees every store (no implicit scoping).
  assert.deepEqual(orderMock.calls.find.at(-1), {});
  assert.deepEqual(orderMock.calls.countDocuments.at(-1), {});
  assert.deepEqual(orderMock.calls.sort.at(-1), { createdAt: -1, _id: -1 });
  assert.equal(orderMock.calls.skip.at(-1), 0);
  assert.equal(orderMock.calls.limit.at(-1), 2);

  // Enrichment is limited to the unique stores/customers on the returned page.
  assert.deepEqual(storeMock.calls.find.at(-1), {
    _id: { $in: [String(storeB._id), String(storeA._id)] },
  });
  assert.deepEqual(userMock.calls.find.at(-1).filter, {
    _id: { $in: [String(customerOne._id), String(customerTwo._id)] },
  });
  assert.equal(userMock.calls.find.at(-1).projection, CUSTOMER_SUMMARY_PROJECTION);

  const firstSummary = pageOneBody.data.orders[0];
  assert.equal(firstSummary.orderNumber, "GB-20250101-00000005");
  assert.equal(firstSummary.orderDate, "2025-01-05T00:00:00.000Z");
  assert.equal(firstSummary.createdAt, "2025-01-05T00:00:00.000Z");
  assert.equal(firstSummary.updatedAt, "2025-01-05T00:00:00.000Z");
  assert.equal(firstSummary.status, ORDER_STATUSES.OUT_FOR_DELIVERY);
  assert.equal(firstSummary.paymentMethod, PAYMENT_METHODS.STRIPE);
  assert.equal(firstSummary.paymentStatus, PAYMENT_STATUSES.PAID);
  assert.equal(firstSummary.storeId, String(storeB._id));
  assert.equal(firstSummary.storeName, "Store Beta");
  assert.equal(firstSummary.customerId, String(customerOne._id));
  assert.equal(firstSummary.customerName, "Customer One");
  assert.deepEqual(firstSummary.store, expectedStoreSummary(storeB));
  assert.deepEqual(
    firstSummary.customer,
    expectedCustomerSummary(customerOne)
  );
  assert.equal(firstSummary.subtotal, orderFive.subtotal);
  assert.equal(firstSummary.discountAmount, orderFive.discountAmount);
  assert.equal(firstSummary.deliveryFee, orderFive.deliveryFee);
  assert.equal(firstSummary.totalAmount, orderFive.totalAmount);
  assert.equal(firstSummary.itemCount, 2);

  assertNoForbiddenKeys(pageOneBody);
  assertNoSecretValues(
    pageOneBody,
    sensitiveSecretsFor([customerOne, customerTwo, admin])
  );

  // Page 2.
  const pageTwoResponse = await call("/api/admin/orders?page=2&limit=2", {
    token,
  });
  assert.equal(pageTwoResponse.status, 200);
  const pageTwoBody = await pageTwoResponse.json();
  assert.deepEqual(
    pageTwoBody.data.orders.map((order) => order.id),
    [String(orderThree._id), String(orderTwo._id)]
  );
  assert.deepEqual(pageTwoBody.data.pagination, {
    page: 2,
    limit: 2,
    total: 5,
    totalPages: 3,
    hasNextPage: true,
    hasPreviousPage: true,
  });
  assert.equal(pageTwoBody.data.orders[0].storeName, "Store Gamma");
  assert.equal(pageTwoBody.data.orders[1].storeName, "Store Beta");

  // Page 3 (last page).
  const pageThreeResponse = await call("/api/admin/orders?page=3&limit=2", {
    token,
  });
  assert.equal(pageThreeResponse.status, 200);
  const pageThreeBody = await pageThreeResponse.json();
  assert.deepEqual(
    pageThreeBody.data.orders.map((order) => order.id),
    [String(orderOne._id)]
  );
  assert.deepEqual(pageThreeBody.data.pagination, {
    page: 3,
    limit: 2,
    total: 5,
    totalPages: 3,
    hasNextPage: false,
    hasPreviousPage: true,
  });

  // Page beyond the last page returns an empty list and does not enrich.
  const storeFindCallsBefore = storeMock.calls.find.length;
  const userFindCallsBefore = userMock.calls.find.length;
  const pageFourResponse = await call("/api/admin/orders?page=4&limit=2", {
    token,
  });
  assert.equal(pageFourResponse.status, 200);
  const pageFourBody = await pageFourResponse.json();
  assert.deepEqual(pageFourBody.data.orders, []);
  assert.deepEqual(pageFourBody.data.pagination, {
    page: 4,
    limit: 2,
    total: 5,
    totalPages: 3,
    hasNextPage: false,
    hasPreviousPage: true,
  });
  assert.equal(storeMock.calls.find.length, storeFindCallsBefore);
  assert.equal(userMock.calls.find.length, userFindCallsBefore);

  // Defaults: page=1, limit=10. Limit boundary 50 is accepted.
  const defaultResponse = await call("/api/admin/orders", { token });
  assert.equal(defaultResponse.status, 200);
  const defaultBody = await defaultResponse.json();
  assert.equal(defaultBody.data.orders.length, 5);
  assert.deepEqual(defaultBody.data.pagination, {
    page: 1,
    limit: 10,
    total: 5,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });

  const maxLimitResponse = await call("/api/admin/orders?limit=50", { token });
  assert.equal(maxLimitResponse.status, 200);
  assert.equal((await maxLimitResponse.json()).data.pagination.limit, 50);

  assert.equal(writeCalls.length, 0);
});

test("HTTP GET /api/admin/orders returns an empty paginated result without Store or Customer lookups", async (t) => {
  const admin = makeUserDoc("admin");
  const orderMock = installOrderMock([]);
  const storeMock = installStoreMock([]);
  const userMock = installUserMock([admin]);

  const call = createHttpClient(await startTestServer(t));
  const response = await call("/api/admin/orders", {
    token: signAccessToken(admin),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, {
    success: true,
    data: {
      orders: [],
      pagination: {
        page: 1,
        limit: 10,
        total: 0,
        totalPages: 0,
        hasNextPage: false,
        hasPreviousPage: false,
      },
    },
  });
  assert.equal(orderMock.calls.find.length, 1);
  assert.equal(orderMock.calls.countDocuments.length, 1);
  assert.equal(storeMock.calls.find.length, 0);
  assert.equal(userMock.calls.find.length, 0);
});

test("HTTP GET /api/admin/orders supports each validated filter", async (t) => {
  const storeA = makeStore({ name: "Filter Store A" });
  const storeB = makeStore({ name: "Filter Store B" });
  const admin = makeUserDoc("admin");
  const customerOne = makeUserDoc("customer", { name: "Filter Customer One" });
  const customerTwo = makeUserDoc("customer", { name: "Filter Customer Two" });

  const orderPending = makeOrderDoc({
    orderNumber: "GB-20250101-00000101",
    storeId: storeA._id,
    customerId: customerOne._id,
    status: ORDER_STATUSES.PENDING,
    paymentStatus: PAYMENT_STATUSES.UNPAID,
    paymentMethod: PAYMENT_METHODS.COD,
    createdAt: new Date("2025-02-01T00:00:00.000Z"),
  });
  const orderStripeConfirmed = makeOrderDoc({
    orderNumber: "GB-20250101-00000102",
    storeId: storeB._id,
    customerId: customerOne._id,
    status: ORDER_STATUSES.CONFIRMED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.STRIPE,
    transactionId: "txn-stripe-confirmed",
    paidAt: new Date("2025-02-02T01:00:00.000Z"),
    createdAt: new Date("2025-02-02T00:00:00.000Z"),
  });
  const orderDeliveredCod = makeOrderDoc({
    orderNumber: "GB-20250101-00000103",
    storeId: storeA._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.COD,
    createdAt: new Date("2025-02-03T00:00:00.000Z"),
  });
  const orderDeliveredStripe = makeOrderDoc({
    orderNumber: "GB-20250101-00000104",
    storeId: storeB._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.STRIPE,
    transactionId: "txn-stripe-delivered",
    paidAt: new Date("2025-02-04T01:00:00.000Z"),
    createdAt: new Date("2025-02-04T00:00:00.000Z"),
  });
  const orderCancelledRefunded = makeOrderDoc({
    orderNumber: "GB-20250101-00000105",
    storeId: storeB._id,
    customerId: customerOne._id,
    status: ORDER_STATUSES.CANCELLED,
    paymentStatus: PAYMENT_STATUSES.REFUNDED,
    paymentMethod: PAYMENT_METHODS.COD,
    createdAt: new Date("2025-02-05T00:00:00.000Z"),
  });

  const orderMock = installOrderMock([
    orderPending,
    orderStripeConfirmed,
    orderDeliveredCod,
    orderDeliveredStripe,
    orderCancelledRefunded,
  ]);
  installStoreMock([storeA, storeB]);
  installUserMock([admin, customerOne, customerTwo]);
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  const cases = [
    {
      query: "status=delivered",
      expectedIds: [orderDeliveredStripe, orderDeliveredCod],
      expectedFilter: { status: ORDER_STATUSES.DELIVERED },
    },
    {
      query: "status=cancelled",
      expectedIds: [orderCancelledRefunded],
      expectedFilter: { status: ORDER_STATUSES.CANCELLED },
    },
    {
      query: "paymentStatus=paid",
      expectedIds: [orderDeliveredStripe, orderDeliveredCod, orderStripeConfirmed],
      expectedFilter: { paymentStatus: PAYMENT_STATUSES.PAID },
    },
    {
      query: "paymentStatus=refunded",
      expectedIds: [orderCancelledRefunded],
      expectedFilter: { paymentStatus: PAYMENT_STATUSES.REFUNDED },
    },
    {
      query: "paymentMethod=stripe",
      expectedIds: [orderDeliveredStripe, orderStripeConfirmed],
      expectedFilter: { paymentMethod: PAYMENT_METHODS.STRIPE },
    },
    {
      query: "paymentMethod=cod",
      expectedIds: [
        orderCancelledRefunded,
        orderDeliveredCod,
        orderPending,
      ],
      expectedFilter: { paymentMethod: PAYMENT_METHODS.COD },
    },
    {
      query: `storeId=${storeA._id}`,
      expectedIds: [orderDeliveredCod, orderPending],
      expectedFilter: { storeId: String(storeA._id) },
    },
    {
      query: `customerId=${customerTwo._id}`,
      expectedIds: [orderDeliveredStripe, orderDeliveredCod],
      expectedFilter: { customerId: String(customerTwo._id) },
    },
  ];

  for (const { query, expectedIds, expectedFilter } of cases) {
    const response = await call(`/api/admin/orders?${query}`, { token });
    assert.equal(response.status, 200, `query ${query} should succeed`);
    const body = await response.json();
    assert.equal(body.success, true, `query ${query}`);
    assert.deepEqual(
      body.data.orders.map((order) => order.id),
      expectedIds.map((order) => String(order._id)),
      `query ${query} should return matching orders newest first`
    );
    assert.deepEqual(orderMock.calls.find.at(-1), expectedFilter);
    assert.deepEqual(orderMock.calls.countDocuments.at(-1), expectedFilter);
    assert.equal(body.data.pagination.total, expectedIds.length);
    assertNoForbiddenKeys(body);
  }

  assert.equal(writeCalls.length, 0);
});

test("HTTP GET /api/admin/orders supports combined filters with pagination metadata", async (t) => {
  const storeA = makeStore({ name: "Combined Store A" });
  const storeB = makeStore({ name: "Combined Store B" });
  const admin = makeUserDoc("admin");
  const customerOne = makeUserDoc("customer", { name: "Combined One" });
  const customerTwo = makeUserDoc("customer", { name: "Combined Two" });

  const matchingOlder = makeOrderDoc({
    orderNumber: "GB-20250101-00000201",
    storeId: storeA._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.COD,
    createdAt: new Date("2025-03-01T00:00:00.000Z"),
  });
  const matchingNewer = makeOrderDoc({
    orderNumber: "GB-20250101-00000202",
    storeId: storeA._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.COD,
    createdAt: new Date("2025-03-02T00:00:00.000Z"),
  });
  const differentStore = makeOrderDoc({
    orderNumber: "GB-20250101-00000203",
    storeId: storeB._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.COD,
    createdAt: new Date("2025-03-03T00:00:00.000Z"),
  });
  const differentCustomer = makeOrderDoc({
    orderNumber: "GB-20250101-00000204",
    storeId: storeA._id,
    customerId: customerOne._id,
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.COD,
    createdAt: new Date("2025-03-04T00:00:00.000Z"),
  });
  const differentMethod = makeOrderDoc({
    orderNumber: "GB-20250101-00000205",
    storeId: storeA._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.STRIPE,
    createdAt: new Date("2025-03-05T00:00:00.000Z"),
  });
  const differentStatus = makeOrderDoc({
    orderNumber: "GB-20250101-00000206",
    storeId: storeA._id,
    customerId: customerTwo._id,
    status: ORDER_STATUSES.CONFIRMED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.COD,
    createdAt: new Date("2025-03-06T00:00:00.000Z"),
  });

  const orderMock = installOrderMock([
    matchingOlder,
    matchingNewer,
    differentStore,
    differentCustomer,
    differentMethod,
    differentStatus,
  ]);
  installStoreMock([storeA, storeB]);
  installUserMock([admin, customerOne, customerTwo]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const expectedFilter = {
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    paymentMethod: PAYMENT_METHODS.COD,
    storeId: String(storeA._id),
    customerId: String(customerTwo._id),
  };
  const baseQuery =
    `status=delivered&paymentStatus=paid&paymentMethod=cod` +
    `&storeId=${storeA._id}&customerId=${customerTwo._id}`;

  const firstResponse = await call(
    `/api/admin/orders?${baseQuery}&page=1&limit=1`,
    { token }
  );
  assert.equal(firstResponse.status, 200);
  const firstBody = await firstResponse.json();
  assert.deepEqual(
    firstBody.data.orders.map((order) => order.id),
    [String(matchingNewer._id)]
  );
  assert.deepEqual(firstBody.data.pagination, {
    page: 1,
    limit: 1,
    total: 2,
    totalPages: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });
  assert.deepEqual(orderMock.calls.find.at(-1), expectedFilter);
  assert.deepEqual(orderMock.calls.countDocuments.at(-1), expectedFilter);

  const secondResponse = await call(
    `/api/admin/orders?${baseQuery}&page=2&limit=1`,
    { token }
  );
  assert.equal(secondResponse.status, 200);
  const secondBody = await secondResponse.json();
  assert.deepEqual(
    secondBody.data.orders.map((order) => order.id),
    [String(matchingOlder._id)]
  );
  assert.deepEqual(secondBody.data.pagination, {
    page: 2,
    limit: 1,
    total: 2,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });
});

// ---------------------------------------------------------------------------
// Query and identifier validation
// ---------------------------------------------------------------------------

test("HTTP GET /api/admin/orders rejects invalid IDs, pagination, filters, unknown parameters, and operator injection without DB access", async (t) => {
  const admin = makeUserDoc("admin");
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const order = makeOrderDoc({ storeId: store._id, customerId: customer._id });

  const orderMock = installOrderMock([order]);
  const storeMock = installStoreMock([store]);
  const userMock = installUserMock([admin, customer]);
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const invalidQueries = [
    // Invalid store/customer ObjectIds and empty/repeated values.
    "storeId=not-an-id",
    "storeId=1234567890abcdef1234567",
    "storeId=1234567890abcdef1234567890",
    "storeId=zzzzzzzzzzzzzzzzzzzzzzzz",
    "storeId=",
    `storeId=${store._id}&storeId=${store._id}`,
    "customerId=not-an-id",
    "customerId=1234567890abcdef1234567",
    "customerId=1234567890abcdef1234567890",
    "customerId=zzzzzzzzzzzzzzzzzzzzzzzz",
    "customerId=",
    `customerId=${customer._id}&customerId=${customer._id}`,
    // Invalid pagination.
    "page=0",
    "page=-1",
    "page=1.5",
    "page=abc",
    "page=",
    "page=1&page=2",
    "page=999999999999999999999999",
    "limit=0",
    "limit=51",
    "limit=abc",
    "limit=",
    "limit=1&limit=2",
    // Invalid enum filters.
    "status=unknown",
    "status=",
    "status=pending&status=delivered",
    "status=PENDING",
    "paymentStatus=unknown",
    "paymentStatus=",
    "paymentStatus=paid&paymentStatus=unpaid",
    "paymentMethod=unknown",
    "paymentMethod=",
    "paymentMethod=cod&paymentMethod=stripe",
    // Unknown query parameters.
    "role=admin",
    "userId=000000000000000000000000",
    "sort=createdAt",
    "populate=customerId",
    "filter[status]=pending",
    "foo=bar",
    "__proto__=polluted",
    "constructor=prototype",
    // MongoDB operator injection attempts (encoded brackets/operators).
    "status%5B%24ne%5D=cancelled",
    "status%5B%24in%5D%5B0%5D=pending",
    "%24where=this.passwordHash",
    "storeId%5B%24ne%5D=000000000000000000000000",
    "customerId%5B%24gt%5D=000000000000000000000000",
    "filter%5B%24or%5D%5B0%5D%5Bstatus%5D=pending",
  ];

  for (const query of invalidQueries) {
    const response = await call(`/api/admin/orders?${query}`, { token });
    assert.equal(
      response.status,
      400,
      `expected 400 for invalid query: ${query}`
    );
    const body = await response.json();
    assert.equal(body.success, false, `query ${query}`);
    assert.ok(
      typeof body.message === "string" && body.message.length > 0,
      `query ${query} should return a clear message`
    );
  }

  assert.equal(orderMock.calls.find.length, 0);
  assert.equal(orderMock.calls.countDocuments.length, 0);
  assert.equal(orderMock.calls.findById.length, 0);
  assert.equal(storeMock.calls.find.length, 0);
  assert.equal(storeMock.calls.findById.length, 0);
  assert.equal(userMock.calls.find.length, 0);
  assert.equal(writeCalls.length, 0);
});

test("HTTP GET /api/admin/orders/:id validates the order id before DB access and returns 404 for nonexistent orders", async (t) => {
  const admin = makeUserDoc("admin");
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const existingOrder = makeOrderDoc({
    storeId: store._id,
    customerId: customer._id,
  });

  const orderMock = installOrderMock([existingOrder]);
  const storeMock = installStoreMock([store]);
  const userMock = installUserMock([admin, customer]);
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const invalidIds = [
    "not-an-id",
    "123",
    "1234567890abcdef1234567",
    "1234567890abcdef1234567890",
    "zzzzzzzzzzzzzzzzzzzzzzzz",
    "%24ne",
    "%7B%22%24ne%22%3A%22x%22%7D",
  ];

  for (const invalidId of invalidIds) {
    const response = await call(`/api/admin/orders/${invalidId}`, { token });
    assert.equal(
      response.status,
      400,
      `expected 400 for invalid order id: ${invalidId}`
    );
    assert.equal((await response.json()).success, false);
  }

  // No order, store, or customer lookup happened before id validation.
  assert.equal(orderMock.calls.findById.length, 0);
  assert.equal(orderMock.calls.find.length, 0);
  assert.equal(storeMock.calls.findById.length, 0);
  assert.equal(storeMock.calls.find.length, 0);
  assert.ok(
    userMock.calls.findById.every((entry) => entry.id === String(admin._id)),
    "only authentication should look up the admin user for invalid ids"
  );
  assert.equal(userMock.calls.find.length, 0);

  // Valid ObjectId that does not resolve to an order -> 404.
  const missingOrderId = oid();
  const userLookupCountBefore = userMock.calls.findById.length;
  const missingResponse = await call(`/api/admin/orders/${missingOrderId}`, {
    token,
  });
  assert.equal(missingResponse.status, 404);
  assert.deepEqual(await missingResponse.json(), {
    success: false,
    message: "Order not found.",
  });
  assert.deepEqual(orderMock.calls.findById, [String(missingOrderId)]);
  assert.equal(storeMock.calls.findById.length, 0);
  assert.equal(userMock.calls.findById.length, userLookupCountBefore + 1);
  assert.ok(
    userMock.calls.findById.every((entry) => entry.id === String(admin._id)),
    "missing order should not trigger customer lookup"
  );
  assert.equal(writeCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Admin order details
// ---------------------------------------------------------------------------

test("HTTP GET /api/admin/orders/:id returns complete safe details from any store", async (t) => {
  const storeA = makeStore({
    name: "Details Store A",
    logo: "https://example.com/store-a.png",
  });
  const storeB = makeStore({ name: "Details Store B" });
  const admin = makeUserDoc("admin", { assignedStoreId: storeA._id });
  const customerA = withSensitiveAuthFields(
    makeUserDoc("customer", {
      name: "Details Customer A",
      phone: "+8801733333333",
    })
  );
  const customerB = withSensitiveAuthFields(
    makeUserDoc("customer", {
      name: "Details Customer B",
      phone: "+8801744444444",
    })
  );

  const productA1 = oid();
  const productA2 = oid();
  const orderA = makeOrderDoc({
    orderNumber: "GB-20250101-00000301",
    storeId: storeA._id,
    customerId: customerA._id,
    items: [
      makeOrderItem(productA1, {
        name: "Organic Bananas",
        image: "https://example.com/images/bananas.jpg",
        unit: "kg",
        quantity: 2,
        originalPrice: 120,
        effectiveUnitPrice: 100,
      }),
      makeOrderItem(productA2, {
        name: "Fresh Milk",
        image: null,
        unit: "litre",
        quantity: 3,
        originalPrice: 50,
        effectiveUnitPrice: 45,
      }),
    ],
    deliveryInfo: {
      name: "Delivery Person A",
      phone: "+8801755555555",
      address: "45 Orchard Lane, Dhaka",
    },
    deliveryFee: 60,
    paymentMethod: PAYMENT_METHODS.STRIPE,
    paymentStatus: PAYMENT_STATUSES.PAID,
    transactionId: "txn_admin_monitor_301",
    paidAt: new Date("2025-04-01T03:30:00.000Z"),
    status: ORDER_STATUSES.DELIVERED,
    statusHistory: makeHistoryForStatus(ORDER_STATUSES.DELIVERED),
    createdAt: new Date("2025-04-01T00:00:00.000Z"),
    updatedAt: new Date("2025-04-01T06:00:00.000Z"),
  });

  const productB1 = oid();
  const orderB = makeOrderDoc({
    orderNumber: "GB-20250101-00000302",
    storeId: storeB._id,
    customerId: customerB._id,
    items: [
      makeOrderItem(productB1, {
        name: "Whole Wheat Bread",
        unit: "pack",
        quantity: 1,
        originalPrice: 80,
        effectiveUnitPrice: 80,
      }),
    ],
    deliveryInfo: {
      name: "Delivery Person B",
      phone: "+8801766666666",
      address: "78 Riverside Road, Dhaka",
    },
    deliveryFee: 60,
    paymentMethod: PAYMENT_METHODS.COD,
    paymentStatus: PAYMENT_STATUSES.UNPAID,
    transactionId: null,
    paidAt: null,
    status: ORDER_STATUSES.CANCELLED,
    statusHistory: makeHistoryForStatus(ORDER_STATUSES.CANCELLED),
    createdAt: new Date("2025-04-02T00:00:00.000Z"),
    updatedAt: new Date("2025-04-02T02:00:00.000Z"),
  });

  const orderMock = installOrderMock([orderA, orderB]);
  const storeMock = installStoreMock([storeA, storeB]);
  const userMock = installUserMock([admin, customerA, customerB]);
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const secrets = sensitiveSecretsFor([admin, customerA, customerB]);

  // Order from Store A.
  const responseA = await call(`/api/admin/orders/${orderA._id}`, { token });
  assert.equal(responseA.status, 200);
  const bodyA = await responseA.json();
  assert.equal(bodyA.success, true);

  const detailsA = bodyA.data.order;
  assert.equal(detailsA.id, String(orderA._id));
  assert.equal(detailsA.orderNumber, "GB-20250101-00000301");
  assert.equal(detailsA.customerId, String(customerA._id));
  assert.equal(detailsA.storeId, String(storeA._id));
  assert.equal(detailsA.status, ORDER_STATUSES.DELIVERED);
  assert.equal(detailsA.createdAt, "2025-04-01T00:00:00.000Z");
  assert.equal(detailsA.updatedAt, "2025-04-01T06:00:00.000Z");
  assert.deepEqual(detailsA.store, expectedStoreSummary(storeA));
  assert.deepEqual(detailsA.customer, expectedCustomerSummary(customerA));
  assert.deepEqual(detailsA.items, [
    {
      productId: String(productA1),
      name: "Organic Bananas",
      image: "https://example.com/images/bananas.jpg",
      unit: "kg",
      quantity: 2,
      originalPrice: 120,
      effectiveUnitPrice: 100,
      discountPerUnit: 20,
      discountAmount: 40,
      lineSubtotal: 200,
    },
    {
      productId: String(productA2),
      name: "Fresh Milk",
      image: null,
      unit: "litre",
      quantity: 3,
      originalPrice: 50,
      effectiveUnitPrice: 45,
      discountPerUnit: 5,
      discountAmount: 15,
      lineSubtotal: 135,
    },
  ]);
  assert.deepEqual(detailsA.deliveryInfo, {
    name: "Delivery Person A",
    phone: "+8801755555555",
    address: "45 Orchard Lane, Dhaka",
  });
  assert.equal(detailsA.subtotal, 390);
  assert.equal(detailsA.discountAmount, 55);
  assert.equal(detailsA.deliveryFee, 60);
  assert.equal(detailsA.totalAmount, 395);
  assert.equal(detailsA.paymentMethod, PAYMENT_METHODS.STRIPE);
  assert.equal(detailsA.paymentStatus, PAYMENT_STATUSES.PAID);
  assert.equal(detailsA.transactionId, "txn_admin_monitor_301");
  assert.equal(detailsA.paidAt, "2025-04-01T03:30:00.000Z");
  assert.deepEqual(
    detailsA.statusHistory,
    makeHistoryForStatus(ORDER_STATUSES.DELIVERED).map((entry) => ({
      status: entry.status,
      changedAt: entry.changedAt.toISOString(),
      note: entry.note,
    }))
  );

  assertNoForbiddenKeys(bodyA);
  assertNoSecretValues(bodyA, secrets);

  // Store and customer enrichment lookups used safe projections.
  assert.deepEqual(storeMock.calls.findById, [String(storeA._id)]);
  assert.ok(
    userMock.calls.findById.some(
      (entry) =>
        entry.id === String(customerA._id) &&
        entry.projection === CUSTOMER_SUMMARY_PROJECTION
    ),
    "customer detail lookup should request only safe fields"
  );

  // Order from Store B (different store and customer) is also visible.
  const responseB = await call(`/api/admin/orders/${orderB._id}`, { token });
  assert.equal(responseB.status, 200);
  const bodyB = await responseB.json();
  assert.equal(bodyB.success, true);

  const detailsB = bodyB.data.order;
  assert.equal(detailsB.id, String(orderB._id));
  assert.equal(detailsB.orderNumber, "GB-20250101-00000302");
  assert.equal(detailsB.customerId, String(customerB._id));
  assert.equal(detailsB.storeId, String(storeB._id));
  assert.equal(detailsB.status, ORDER_STATUSES.CANCELLED);
  assert.deepEqual(detailsB.store, expectedStoreSummary(storeB));
  assert.deepEqual(detailsB.customer, expectedCustomerSummary(customerB));
  assert.deepEqual(detailsB.items, [
    {
      productId: String(productB1),
      name: "Whole Wheat Bread",
      image: "https://example.com/images/bananas.jpg",
      unit: "pack",
      quantity: 1,
      originalPrice: 80,
      effectiveUnitPrice: 80,
      discountPerUnit: 0,
      discountAmount: 0,
      lineSubtotal: 80,
    },
  ]);
  assert.equal(detailsB.subtotal, 80);
  assert.equal(detailsB.discountAmount, 0);
  assert.equal(detailsB.deliveryFee, 60);
  assert.equal(detailsB.totalAmount, 140);
  assert.equal(detailsB.paymentMethod, PAYMENT_METHODS.COD);
  assert.equal(detailsB.paymentStatus, PAYMENT_STATUSES.UNPAID);
  assert.equal(detailsB.transactionId, null);
  assert.equal(detailsB.paidAt, null);
  assert.deepEqual(
    detailsB.statusHistory,
    makeHistoryForStatus(ORDER_STATUSES.CANCELLED).map((entry) => ({
      status: entry.status,
      changedAt: entry.changedAt.toISOString(),
      note: entry.note,
    }))
  );

  assertNoForbiddenKeys(bodyB);
  assertNoSecretValues(bodyB, secrets);

  assert.deepEqual(orderMock.calls.findById, [
    String(orderA._id),
    String(orderB._id),
  ]);
  assert.equal(writeCalls.length, 0);
});

test("HTTP GET /api/admin/orders/:id tolerates missing Store or Customer records with null summaries", async (t) => {
  const admin = makeUserDoc("admin");
  const missingStoreId = oid();
  const missingCustomerId = oid();
  const orphanOrder = makeOrderDoc({
    storeId: missingStoreId,
    customerId: missingCustomerId,
  });

  installOrderMock([orphanOrder]);
  installStoreMock([]);
  installUserMock([admin]);

  const call = createHttpClient(await startTestServer(t));
  const response = await call(`/api/admin/orders/${orphanOrder._id}`, {
    token: signAccessToken(admin),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.order.store, null);
  assert.equal(body.data.order.customer, null);
  assert.equal(body.data.order.storeId, String(missingStoreId));
  assert.equal(body.data.order.customerId, String(missingCustomerId));
  assertNoForbiddenKeys(body);
});

// ---------------------------------------------------------------------------
// Safe error handling
// ---------------------------------------------------------------------------

test("HTTP admin order endpoints return safe 500 responses for unexpected database errors", async (t) => {
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalConsoleError;
  });

  const admin = makeUserDoc("admin");
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const order = makeOrderDoc({ storeId: store._id, customerId: customer._id });
  const secretErrorText =
    "MongoServerError: connect failed mongodb://dbadmin:supersecret@db.internal/greenbasket";
  const leakedSecrets = [
    "MongoServerError",
    "mongodb://",
    "supersecret",
    "db.internal",
    "stack",
  ];

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  async function assertSafe500(response) {
    assert.equal(response.status, 500);
    const body = await response.json();
    assert.deepEqual(body, {
      success: false,
      message: "Unable to complete the order request.",
    });
    const text = JSON.stringify(body);
    for (const secret of leakedSecrets) {
      assert.ok(!text.includes(secret), `500 response leaked "${secret}"`);
    }
  }

  // List: Order.find failure.
  {
    installOrderMock([order], {
      beforeFind() {
        throw new Error(secretErrorText);
      },
    });
    installStoreMock([store]);
    installUserMock([admin, customer]);
    const response = await call("/api/admin/orders", { token });
    await assertSafe500(response);
  }

  // List: Order.countDocuments failure.
  {
    installOrderMock([order], {
      beforeCountDocuments() {
        throw new Error(secretErrorText);
      },
    });
    installStoreMock([store]);
    installUserMock([admin, customer]);
    const response = await call("/api/admin/orders", { token });
    await assertSafe500(response);
  }

  // List: Store enrichment failure.
  {
    installOrderMock([order]);
    installStoreMock([store], {
      beforeFind() {
        throw new Error(secretErrorText);
      },
    });
    installUserMock([admin, customer]);
    const response = await call("/api/admin/orders", { token });
    await assertSafe500(response);
  }

  // List: Customer enrichment failure.
  {
    installOrderMock([order]);
    installStoreMock([store]);
    installUserMock([admin, customer], {
      beforeFind() {
        throw new Error(secretErrorText);
      },
    });
    const response = await call("/api/admin/orders", { token });
    await assertSafe500(response);
  }

  // Detail: Order.findById failure.
  {
    installOrderMock([order], {
      beforeFindById() {
        throw new Error(secretErrorText);
      },
    });
    installStoreMock([store]);
    installUserMock([admin, customer]);
    const response = await call(`/api/admin/orders/${order._id}`, { token });
    await assertSafe500(response);
  }

  // Detail: Store lookup failure.
  {
    installOrderMock([order]);
    installStoreMock([store], {
      beforeFindById() {
        throw new Error(secretErrorText);
      },
    });
    installUserMock([admin, customer]);
    const response = await call(`/api/admin/orders/${order._id}`, { token });
    await assertSafe500(response);
  }

  // Detail: Customer lookup failure (admin auth lookup still succeeds).
  {
    installOrderMock([order]);
    installStoreMock([store]);
    installUserMock([admin, customer], {
      beforeFindById(id) {
        if (String(id) === String(customer._id)) {
          throw new Error(secretErrorText);
        }
      },
    });
    const response = await call(`/api/admin/orders/${order._id}`, { token });
    await assertSafe500(response);
  }
});

// ---------------------------------------------------------------------------
// Read-only monitoring guarantees
// ---------------------------------------------------------------------------

test("HTTP admin order monitoring endpoints never mutate records and no admin order mutation routes exist", async (t) => {
  const admin = makeUserDoc("admin");
  const customer = withSensitiveAuthFields(makeUserDoc("customer"));
  const store = makeStore({ name: "Read Only Store" });
  const productId = oid();
  const order = makeOrderDoc({
    storeId: store._id,
    customerId: customer._id,
    items: [makeOrderItem(productId, { quantity: 2 })],
    status: ORDER_STATUSES.CONFIRMED,
    paymentMethod: PAYMENT_METHODS.COD,
    paymentStatus: PAYMENT_STATUSES.UNPAID,
    transactionId: null,
    paidAt: null,
    statusHistory: makeHistoryForStatus(ORDER_STATUSES.CONFIRMED),
  });
  const orderSnapshot = JSON.stringify(order.toPublicJSON());

  const orderMock = installOrderMock([order]);
  installStoreMock([store]);
  installUserMock([admin, customer]);
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  // Read list and detail successfully.
  const listResponse = await call(
    `/api/admin/orders?status=confirmed&storeId=${store._id}&customerId=${customer._id}`,
    { token }
  );
  assert.equal(listResponse.status, 200);
  assert.equal((await listResponse.json()).success, true);

  const detailResponse = await call(`/api/admin/orders/${order._id}`, {
    token,
  });
  assert.equal(detailResponse.status, 200);
  assert.equal((await detailResponse.json()).success, true);

  // No write method on Order, Product, Cart, Store, or User was called.
  assert.equal(writeCalls.length, 0);

  // Order document, including status history and payment fields, is untouched.
  assert.equal(JSON.stringify(order.toPublicJSON()), orderSnapshot);
  assert.equal(order.status, ORDER_STATUSES.CONFIRMED);
  assert.equal(order.paymentStatus, PAYMENT_STATUSES.UNPAID);
  assert.equal(order.transactionId, null);
  assert.equal(order.paidAt, null);
  assert.equal(order.statusHistory.length, 2);
  assert.equal(orderMock.calls.find.length, 1);
  assert.equal(orderMock.calls.findById.length, 1);

  // No admin order mutation routes are registered; every mutation falls
  // through to the application's normal 404 handler without writing anything.
  const mutationRequests = [
    ["POST", "/api/admin/orders", { status: "cancelled" }],
    ["POST", `/api/admin/orders/${order._id}/cancel`, undefined],
    ["PATCH", `/api/admin/orders/${order._id}`, { status: "cancelled" }],
    [
      "PATCH",
      `/api/admin/orders/${order._id}/status`,
      { status: "cancelled" },
    ],
    ["PUT", `/api/admin/orders/${order._id}`, { status: "cancelled" }],
    ["DELETE", `/api/admin/orders/${order._id}`, undefined],
    ["DELETE", "/api/admin/orders", undefined],
  ];

  for (const [method, path, body] of mutationRequests) {
    const response = await call(path, { method, token, body });
    assert.equal(
      response.status,
      404,
      `${method} ${path} should not be an admin order endpoint`
    );
    const payload = await response.json();
    assert.equal(payload.success, false);
    assert.match(payload.message, /Route not found/i);
  }

  assert.equal(writeCalls.length, 0);
  assert.equal(JSON.stringify(order.toPublicJSON()), orderSnapshot);
});
