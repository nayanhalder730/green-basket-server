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
import { USER_ROLES } from "../src/utils/constants.js";
import { signAccessToken } from "../src/lib/jwt.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

// ---------------------------------------------------------------------------
// Test data and helper utilities
//
// All database access in this file is mocked in memory. The HTTP tests use the
// real Express app, route middleware, and controllers over loopback HTTP, but
// they are NOT live MongoDB integration tests. Order.aggregate is backed by a
// small in-memory pipeline interpreter so the controller's actual aggregation
// stages are exercised against test documents.
// ---------------------------------------------------------------------------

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
  userFindById: User.findById,
  userCountDocuments: User.countDocuments,
  storeCountDocuments: Store.countDocuments,
  productCountDocuments: Product.countDocuments,
  orderAggregate: Order.aggregate,
  orderFind: Order.find,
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
  User.findById = originals.userFindById;
  User.countDocuments = originals.userCountDocuments;
  Store.countDocuments = originals.storeCountDocuments;
  Product.countDocuments = originals.productCountDocuments;
  Order.aggregate = originals.orderAggregate;
  Order.find = originals.orderFind;

  for (const entry of originalWrites) {
    entry.model[entry.method] = entry.fn;
  }
});

function oid() {
  return new mongoose.Types.ObjectId();
}

function makeUser(role, overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new User({
    _id: oid(),
    name: "Dashboard User",
    email: `${role}-${suffix}@example.com`,
    phone: "+8801712345678",
    authProvider: "local",
    role,
    isActive: true,
    assignedStoreId: null,
    ...overrides,
  });
}

function makeStore(overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new Store({
    _id: oid(),
    name: "Dashboard Store",
    slug: `dashboard-store-${suffix}`,
    description: "Store used for dashboard analytics tests.",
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
    name: "Dashboard Product",
    slug: `dashboard-product-${suffix}`,
    description: "Product used for dashboard analytics tests.",
    price: 100,
    discountPrice: null,
    category: "pantry",
    brand: "Green Basket",
    images: [],
    stock: 10,
    unit: "piece",
    storeId,
    isActive: true,
    isFeatured: false,
    ...overrides,
  });
}

function makeOrder(overrides = {}) {
  return {
    _id: oid(),
    status: ORDER_STATUSES.PENDING,
    paymentStatus: PAYMENT_STATUSES.UNPAID,
    paymentMethod: PAYMENT_METHODS.COD,
    totalAmount: 100,
    ...overrides,
  };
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

// ---------------------------------------------------------------------------
// In-memory Mongoose mocks and aggregation pipeline interpreter
// ---------------------------------------------------------------------------

function matchesSimpleFilter(doc, filter = {}) {
  for (const [key, expected] of Object.entries(filter)) {
    if (expected !== null && typeof expected === "object") {
      throw new Error(
        `Unsupported filter operator in test mock for key: ${key}`
      );
    }
    if (doc[key] !== expected) return false;
  }
  return true;
}

function matchesAggregateMatch(doc, condition = {}) {
  for (const [field, expected] of Object.entries(condition)) {
    const value = doc[field];

    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      if (Object.hasOwn(expected, "$ne")) {
        if (value === expected.$ne) return false;
        continue;
      }
      if (Object.hasOwn(expected, "$eq")) {
        if (value !== expected.$eq) return false;
        continue;
      }
      throw new Error(
        `Unsupported $match operator in test mock: ${JSON.stringify(expected)}`
      );
    }

    if (value !== expected) return false;
  }
  return true;
}

function evaluateAggregateExpression(expression, doc) {
  if (typeof expression === "string") {
    return expression.startsWith("$") ? doc[expression.slice(1)] : expression;
  }

  if (
    typeof expression === "number" ||
    typeof expression === "boolean" ||
    expression === null
  ) {
    return expression;
  }

  if (Array.isArray(expression)) {
    return expression.map((entry) =>
      evaluateAggregateExpression(entry, doc)
    );
  }

  if (expression && typeof expression === "object") {
    if (Object.hasOwn(expression, "$eq")) {
      const [left, right] = expression.$eq.map((entry) =>
        evaluateAggregateExpression(entry, doc)
      );
      return left === right;
    }
    if (Object.hasOwn(expression, "$ne")) {
      const [left, right] = expression.$ne.map((entry) =>
        evaluateAggregateExpression(entry, doc)
      );
      return left !== right;
    }
    if (Object.hasOwn(expression, "$cond")) {
      const [condition, whenTrue, whenFalse] = expression.$cond;
      return evaluateAggregateExpression(condition, doc)
        ? evaluateAggregateExpression(whenTrue, doc)
        : evaluateAggregateExpression(whenFalse, doc);
    }
    if (Object.hasOwn(expression, "$multiply")) {
      return expression.$multiply
        .map((entry) => evaluateAggregateExpression(entry, doc))
        .reduce((total, value) => total * value, 1);
    }
    if (Object.hasOwn(expression, "$round")) {
      const [valueExpression, placeExpression] = expression.$round;
      const value = evaluateAggregateExpression(valueExpression, doc);
      const places = evaluateAggregateExpression(placeExpression, doc);
      const factor = 10 ** places;
      return Math.round(value * factor) / factor;
    }
  }

  throw new Error(
    `Unsupported aggregation expression in test mock: ${JSON.stringify(expression)}`
  );
}

function runAggregationPipeline(docs, pipeline) {
  let current = [...docs];

  for (const stage of pipeline) {
    if (stage.$match) {
      current = current.filter((doc) =>
        matchesAggregateMatch(doc, stage.$match)
      );
      continue;
    }

    if (stage.$group) {
      // MongoDB $group emits no document when the input stream is empty.
      if (current.length === 0) {
        current = [];
        continue;
      }

      const groupSpec = stage.$group;
      if (groupSpec._id !== null) {
        throw new Error(
          "Only _id: null grouping is supported in the test mock."
        );
      }

      const groupResult = { _id: null };
      for (const [field, accumulator] of Object.entries(groupSpec)) {
        if (field === "_id") continue;
        if (
          !accumulator ||
          typeof accumulator !== "object" ||
          !Object.hasOwn(accumulator, "$sum")
        ) {
          throw new Error(
            `Unsupported $group accumulator in test mock for field: ${field}`
          );
        }

        const sumExpression = accumulator.$sum;
        groupResult[field] = current.reduce((total, doc) => {
          const value = evaluateAggregateExpression(sumExpression, doc);
          return (
            total +
            (typeof value === "number" && Number.isFinite(value) ? value : 0)
          );
        }, 0);
      }

      current = [groupResult];
      continue;
    }

    if (stage.$project) {
      current = current.map((doc) => {
        const projected = {};
        for (const [field, include] of Object.entries(stage.$project)) {
          if (include !== 1) continue;
          projected[field] = doc[field];
        }
        return projected;
      });
      continue;
    }

    throw new Error(
      `Unsupported aggregation stage in test mock: ${JSON.stringify(stage)}`
    );
  }

  return current;
}

function installDashboardMocks({
  users = [],
  stores = [],
  products = [],
  orders = [],
  options = {},
} = {}) {
  const usersById = new Map(users.map((user) => [String(user._id), user]));
  const calls = {
    userFindById: [],
    userCountDocuments: [],
    storeCountDocuments: [],
    productCountDocuments: [],
    orderAggregate: [],
    orderFind: [],
  };

  User.findById = async (id, projection) => {
    calls.userFindById.push({ id: String(id), projection });
    if (options.beforeUserFindById) {
      await options.beforeUserFindById(id, projection);
    }
    return usersById.get(String(id)) ?? null;
  };

  User.countDocuments = async (filter = {}) => {
    calls.userCountDocuments.push(filter);
    if (options.beforeUserCountDocuments) {
      await options.beforeUserCountDocuments(filter);
    }
    if (options.userCountOverride) {
      const override = options.userCountOverride(filter);
      if (override !== undefined) return override;
    }
    return users.filter((user) => matchesSimpleFilter(user, filter)).length;
  };

  Store.countDocuments = async (filter = {}) => {
    calls.storeCountDocuments.push(filter);
    if (options.beforeStoreCountDocuments) {
      await options.beforeStoreCountDocuments(filter);
    }
    return stores.filter((store) => matchesSimpleFilter(store, filter)).length;
  };

  Product.countDocuments = async (filter = {}) => {
    calls.productCountDocuments.push(filter);
    if (options.beforeProductCountDocuments) {
      await options.beforeProductCountDocuments(filter);
    }
    return products.filter((product) => matchesSimpleFilter(product, filter))
      .length;
  };

  Order.aggregate = async (pipeline) => {
    const callIndex = calls.orderAggregate.length;
    calls.orderAggregate.push(pipeline);
    if (options.beforeOrderAggregate) {
      await options.beforeOrderAggregate(pipeline, callIndex);
    }
    return runAggregationPipeline(orders, pipeline);
  };

  Order.find = (...args) => {
    calls.orderFind.push(args);
    throw new Error(
      "Order.find must not be used by dashboard analytics; aggregation is required."
    );
  };

  return { calls, users, stores, products, orders };
}

function installWriteSpies() {
  const calls = [];

  for (const target of writeSpyTargets) {
    for (const method of WRITE_METHODS) {
      if (typeof target.model[method] !== "function") continue;
      target.model[method] = async (...args) => {
        calls.push({ model: target.name, method, args });
        throw new Error(
          `Unexpected ${target.name}.${method} write during dashboard request.`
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
// Authorization
// ---------------------------------------------------------------------------

test("HTTP admin dashboard stats enforce authentication, active admin role, and ignore client-supplied role hints", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const customer = makeUser(USER_ROLES.CUSTOMER);
  const manager = makeUser(USER_ROLES.STORE_MANAGER);
  const inactiveAdmin = makeUser(USER_ROLES.ADMIN, { isActive: false });
  const store = makeStore();
  const product = makeProduct(store._id);
  const order = makeOrder({ status: ORDER_STATUSES.DELIVERED });

  const mocks = installDashboardMocks({
    users: [admin, customer, manager, inactiveAdmin],
    stores: [store],
    products: [product],
    orders: [order],
  });
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const path = "/api/admin/dashboard/stats";

  const anonymous = await call(path);
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).success, false);

  for (const [label, user] of [
    ["customer", customer],
    ["store manager", manager],
    ["inactive admin", inactiveAdmin],
  ]) {
    const response = await call(path, { token: signAccessToken(user) });
    assert.equal(response.status, 403, `should reject ${label}`);
    assert.equal((await response.json()).success, false);
  }

  // Client-supplied role hints must never bypass database-backed role checks.
  const spoofedCustomer = await call(`${path}?role=admin&userId=${admin._id}`, {
    token: signAccessToken(customer),
    headers: { "x-user-role": "admin" },
  });
  assert.equal(spoofedCustomer.status, 403);

  const spoofedManager = await call(path, {
    token: signAccessToken(manager),
    headers: { "x-user-role": "admin" },
  });
  assert.equal(spoofedManager.status, 403);

  // Denied requests must not run any analytics query or mutation.
  assert.equal(mocks.calls.userCountDocuments.length, 0);
  assert.equal(mocks.calls.storeCountDocuments.length, 0);
  assert.equal(mocks.calls.productCountDocuments.length, 0);
  assert.equal(mocks.calls.orderAggregate.length, 0);
  assert.equal(mocks.calls.orderFind.length, 0);
  assert.equal(writeCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Dynamic statistics
// ---------------------------------------------------------------------------

test("HTTP GET /api/admin/dashboard/stats returns dynamically aggregated user, store, product, order, and revenue statistics", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN, {
    passwordHash: "$2b$10$DASHBOARDSECRETPASSWORDHASH",
    googleId: "dashboard-google-secret",
  });
  const otherAdmin = makeUser(USER_ROLES.ADMIN, { isActive: false });
  const customerOne = makeUser(USER_ROLES.CUSTOMER);
  const customerTwo = makeUser(USER_ROLES.CUSTOMER);
  const inactiveCustomer = makeUser(USER_ROLES.CUSTOMER, { isActive: false });
  const managerOne = makeUser(USER_ROLES.STORE_MANAGER);
  const inactiveManager = makeUser(USER_ROLES.STORE_MANAGER, {
    isActive: false,
  });

  const storeOne = makeStore({ name: "Active Store One" });
  const storeTwo = makeStore({ name: "Active Store Two" });
  const inactiveStore = makeStore({ name: "Inactive Store", isActive: false });

  const productOne = makeProduct(storeOne._id);
  const productTwo = makeProduct(storeOne._id);
  const inactiveProduct = makeProduct(storeTwo._id, { isActive: false });
  const productThree = makeProduct(storeTwo._id);

  const orders = [
    makeOrder({
      status: ORDER_STATUSES.DELIVERED,
      paymentStatus: PAYMENT_STATUSES.PAID,
      paymentMethod: PAYMENT_METHODS.STRIPE,
      totalAmount: 100.1,
    }),
    makeOrder({
      status: ORDER_STATUSES.DELIVERED,
      paymentStatus: PAYMENT_STATUSES.PAID,
      paymentMethod: PAYMENT_METHODS.COD,
      totalAmount: 250.2,
    }),
    makeOrder({
      status: ORDER_STATUSES.PENDING,
      paymentStatus: PAYMENT_STATUSES.UNPAID,
      paymentMethod: PAYMENT_METHODS.COD,
      totalAmount: 50,
    }),
    makeOrder({
      status: ORDER_STATUSES.CONFIRMED,
      paymentStatus: PAYMENT_STATUSES.FAILED,
      paymentMethod: PAYMENT_METHODS.STRIPE,
      totalAmount: 75,
    }),
    makeOrder({
      status: ORDER_STATUSES.CANCELLED,
      paymentStatus: PAYMENT_STATUSES.PAID,
      paymentMethod: PAYMENT_METHODS.COD,
      totalAmount: 999.99,
    }),
    makeOrder({
      status: ORDER_STATUSES.OUT_FOR_DELIVERY,
      paymentStatus: PAYMENT_STATUSES.REFUNDED,
      paymentMethod: PAYMENT_METHODS.STRIPE,
      totalAmount: 30,
    }),
    makeOrder({
      status: ORDER_STATUSES.READY_FOR_DELIVERY,
      paymentStatus: PAYMENT_STATUSES.PAID,
      paymentMethod: PAYMENT_METHODS.STRIPE,
      totalAmount: 19.99,
    }),
    makeOrder({
      status: ORDER_STATUSES.CANCELLED,
      paymentStatus: PAYMENT_STATUSES.UNPAID,
      paymentMethod: PAYMENT_METHODS.COD,
      totalAmount: 45,
    }),
  ];

  const mocks = installDashboardMocks({
    users: [
      admin,
      otherAdmin,
      customerOne,
      customerTwo,
      inactiveCustomer,
      managerOne,
      inactiveManager,
    ],
    stores: [storeOne, storeTwo, inactiveStore],
    products: [productOne, productTwo, inactiveProduct, productThree],
    orders,
  });
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const response = await call("/api/admin/dashboard/stats", {
    token: signAccessToken(admin),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.message, "Dashboard statistics retrieved successfully.");
  assert.deepEqual(body.data, {
    users: {
      totalCustomers: 3,
      totalStoreManagers: 2,
      totalAdmins: 2,
    },
    stores: {
      totalStores: 3,
    },
    products: {
      totalProducts: 4,
    },
    orders: {
      totalOrders: 8,
      pendingOrders: 1,
      confirmedOrders: 1,
      deliveredOrders: 2,
      cancelledOrders: 2,
    },
    revenue: {
      totalRevenue: 370.29,
      successfulPaymentCount: 3,
    },
  });

  // Counts are role-filtered and totals include inactive records.
  assert.equal(mocks.calls.userCountDocuments.length, 3);
  const roleFilters = mocks.calls.userCountDocuments.map((filter) => filter.role);
  assert.deepEqual(
    [...roleFilters].sort(),
    [USER_ROLES.ADMIN, USER_ROLES.CUSTOMER, USER_ROLES.STORE_MANAGER].sort()
  );
  assert.ok(
    mocks.calls.userCountDocuments.every(
      (filter) => Object.keys(filter).length === 1 && filter.role
    ),
    "each user category must be counted by its single role field"
  );
  assert.deepEqual(mocks.calls.storeCountDocuments, [{}]);
  assert.deepEqual(mocks.calls.productCountDocuments, [{}]);

  // Order statistics and revenue use aggregation, never a full document scan.
  assert.equal(mocks.calls.orderAggregate.length, 2);
  assert.equal(mocks.calls.orderFind.length, 0);

  const [orderPipeline, revenuePipeline] = mocks.calls.orderAggregate;

  // Order status pipeline: one $group pass with $sum counters per status.
  assert.equal(orderPipeline[0].$group._id, null);
  assert.deepEqual(orderPipeline[0].$group.totalOrders, { $sum: 1 });
  assert.deepEqual(orderPipeline[0].$group.pendingOrders, {
    $sum: {
      $cond: [{ $eq: ["$status", ORDER_STATUSES.PENDING] }, 1, 0],
    },
  });
  assert.deepEqual(orderPipeline[0].$group.confirmedOrders, {
    $sum: {
      $cond: [{ $eq: ["$status", ORDER_STATUSES.CONFIRMED] }, 1, 0],
    },
  });
  assert.deepEqual(orderPipeline[0].$group.deliveredOrders, {
    $sum: {
      $cond: [{ $eq: ["$status", ORDER_STATUSES.DELIVERED] }, 1, 0],
    },
  });
  assert.deepEqual(orderPipeline[0].$group.cancelledOrders, {
    $sum: {
      $cond: [{ $eq: ["$status", ORDER_STATUSES.CANCELLED] }, 1, 0],
    },
  });

  // Revenue pipeline: $match paid non-cancelled orders, then $sum in minor units.
  assert.deepEqual(revenuePipeline[0], {
    $match: {
      paymentStatus: PAYMENT_STATUSES.PAID,
      status: { $ne: ORDER_STATUSES.CANCELLED },
    },
  });
  assert.deepEqual(revenuePipeline[1].$group.successfulPaymentCount, {
    $sum: 1,
  });
  assert.deepEqual(revenuePipeline[1].$group.totalRevenueMinor, {
    $sum: {
      $round: [{ $multiply: ["$totalAmount", 100] }, 0],
    },
  });

  assertNoForbiddenKeys(body);
  assertNoSecretValues(body, [
    "$2b$10$DASHBOARDSECRETPASSWORDHASH",
    "dashboard-google-secret",
  ]);
  assert.equal(writeCalls.length, 0);
});

test("HTTP GET /api/admin/dashboard/stats excludes pending, failed, refunded, and cancelled payments from revenue and avoids floating-point drift", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore();
  const orders = [
    makeOrder({
      status: ORDER_STATUSES.DELIVERED,
      paymentStatus: PAYMENT_STATUSES.PAID,
      paymentMethod: PAYMENT_METHODS.STRIPE,
      totalAmount: 0.1,
    }),
    makeOrder({
      status: ORDER_STATUSES.OUT_FOR_DELIVERY,
      paymentStatus: PAYMENT_STATUSES.PAID,
      paymentMethod: PAYMENT_METHODS.COD,
      totalAmount: 0.2,
    }),
    makeOrder({
      status: ORDER_STATUSES.PENDING,
      paymentStatus: PAYMENT_STATUSES.UNPAID,
      totalAmount: 50,
    }),
    makeOrder({
      status: ORDER_STATUSES.CONFIRMED,
      paymentStatus: PAYMENT_STATUSES.FAILED,
      totalAmount: 75,
    }),
    makeOrder({
      status: ORDER_STATUSES.DELIVERED,
      paymentStatus: PAYMENT_STATUSES.REFUNDED,
      totalAmount: 30,
    }),
    makeOrder({
      status: ORDER_STATUSES.CANCELLED,
      paymentStatus: PAYMENT_STATUSES.PAID,
      totalAmount: 999,
    }),
    makeOrder({
      status: ORDER_STATUSES.CANCELLED,
      paymentStatus: PAYMENT_STATUSES.REFUNDED,
      totalAmount: 15,
    }),
  ];

  const mocks = installDashboardMocks({
    users: [admin],
    stores: [store],
    products: [makeProduct(store._id)],
    orders,
  });

  const call = createHttpClient(await startTestServer(t));
  const response = await call("/api/admin/dashboard/stats", {
    token: signAccessToken(admin),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.revenue.totalRevenue, 0.3);
  assert.equal(body.data.revenue.successfulPaymentCount, 2);
  assert.deepEqual(body.data.orders, {
    totalOrders: 7,
    pendingOrders: 1,
    confirmedOrders: 1,
    deliveredOrders: 2,
    cancelledOrders: 2,
  });
  assert.equal(mocks.calls.orderAggregate.length, 2);
  assert.equal(mocks.calls.orderFind.length, 0);
});

// ---------------------------------------------------------------------------
// Empty results and safe errors
// ---------------------------------------------------------------------------

test("HTTP GET /api/admin/dashboard/stats returns valid zero values for empty data and empty aggregation results", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  // No stores, products, or orders exist; only the authenticated admin account.
  const mocks = installDashboardMocks({
    users: [admin],
    stores: [],
    products: [],
    orders: [],
  });

  const response = await call("/api/admin/dashboard/stats", { token });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.deepEqual(body.data, {
    users: {
      totalCustomers: 0,
      totalStoreManagers: 0,
      totalAdmins: 1,
    },
    stores: { totalStores: 0 },
    products: { totalProducts: 0 },
    orders: {
      totalOrders: 0,
      pendingOrders: 0,
      confirmedOrders: 0,
      deliveredOrders: 0,
      cancelledOrders: 0,
    },
    revenue: {
      totalRevenue: 0,
      successfulPaymentCount: 0,
    },
  });
  assert.equal(mocks.calls.orderAggregate.length, 2);
  assert.equal(mocks.calls.orderFind.length, 0);

  // All count queries returning zero and both aggregations returning [] still
  // produce a complete zero-filled response (no null or missing fields).
  installDashboardMocks({
    users: [admin],
    stores: [],
    products: [],
    orders: [],
    options: { userCountOverride: () => 0 },
  });

  const allZeroResponse = await call("/api/admin/dashboard/stats", { token });
  assert.equal(allZeroResponse.status, 200);
  assert.deepEqual((await allZeroResponse.json()).data, {
    users: {
      totalCustomers: 0,
      totalStoreManagers: 0,
      totalAdmins: 0,
    },
    stores: { totalStores: 0 },
    products: { totalProducts: 0 },
    orders: {
      totalOrders: 0,
      pendingOrders: 0,
      confirmedOrders: 0,
      deliveredOrders: 0,
      cancelledOrders: 0,
    },
    revenue: {
      totalRevenue: 0,
      successfulPaymentCount: 0,
    },
  });
});

test("HTTP GET /api/admin/dashboard/stats returns safe 500 responses when count or aggregation queries fail", async (t) => {
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalConsoleError;
  });

  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore();
  const secretErrorText =
    "MongoServerError: connect failed mongodb://dbadmin:supersecret@db.internal/greenbasket";
  const leakedTerms = [
    "MongoServerError",
    "mongodb://",
    "supersecret",
    "db.internal",
    "stack",
  ];

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const baseData = {
    users: [admin],
    stores: [store],
    products: [makeProduct(store._id)],
    orders: [makeOrder({ status: ORDER_STATUSES.DELIVERED })],
  };

  const failureScenarios = [
    {
      label: "User.countDocuments failure",
      options: {
        beforeUserCountDocuments() {
          throw new Error(secretErrorText);
        },
      },
    },
    {
      label: "Store.countDocuments failure",
      options: {
        beforeStoreCountDocuments() {
          throw new Error(secretErrorText);
        },
      },
    },
    {
      label: "Product.countDocuments failure",
      options: {
        beforeProductCountDocuments() {
          throw new Error(secretErrorText);
        },
      },
    },
    {
      label: "Order.aggregate order-stats failure",
      options: {
        beforeOrderAggregate(_pipeline, callIndex) {
          if (callIndex === 0) {
            throw new Error(secretErrorText);
          }
        },
      },
    },
    {
      label: "Order.aggregate revenue failure",
      options: {
        beforeOrderAggregate(_pipeline, callIndex) {
          if (callIndex === 1) {
            throw new Error(secretErrorText);
          }
        },
      },
    },
  ];

  for (const scenario of failureScenarios) {
    installDashboardMocks({ ...baseData, options: scenario.options });
    const response = await call("/api/admin/dashboard/stats", { token });
    assert.equal(response.status, 500, scenario.label);
    const body = await response.json();
    assert.deepEqual(
      body,
      {
        success: false,
        message: "Unable to load dashboard statistics.",
      },
      scenario.label
    );
    const text = JSON.stringify(body);
    for (const term of leakedTerms) {
      assert.ok(
        !text.includes(term),
        `${scenario.label} leaked "${term}" in response`
      );
    }
  }
});

// ---------------------------------------------------------------------------
// Read-only guarantees
// ---------------------------------------------------------------------------

test("HTTP admin dashboard stats never mutate records and exposes no mutation routes", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const customer = makeUser(USER_ROLES.CUSTOMER);
  const manager = makeUser(USER_ROLES.STORE_MANAGER);
  const store = makeStore();
  const product = makeProduct(store._id);
  const order = makeOrder({
    status: ORDER_STATUSES.DELIVERED,
    paymentStatus: PAYMENT_STATUSES.PAID,
    totalAmount: 120.5,
  });

  const usersSnapshot = JSON.stringify(
    [admin, customer, manager].map((user) => user.toPublicJSON())
  );
  const storeSnapshot = JSON.stringify(store.toPublicJSON());
  const productSnapshot = JSON.stringify(product.toPublicJSON());
  const orderSnapshot = JSON.stringify(order);

  const mocks = installDashboardMocks({
    users: [admin, customer, manager],
    stores: [store],
    products: [product],
    orders: [order],
  });
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  const response = await call("/api/admin/dashboard/stats", { token });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.deepEqual(body.data.users, {
    totalCustomers: 1,
    totalStoreManagers: 1,
    totalAdmins: 1,
  });
  assert.deepEqual(body.data.revenue, {
    totalRevenue: 120.5,
    successfulPaymentCount: 1,
  });

  assert.equal(writeCalls.length, 0);
  assert.equal(mocks.calls.orderFind.length, 0);
  assert.equal(
    JSON.stringify([admin, customer, manager].map((user) => user.toPublicJSON())),
    usersSnapshot
  );
  assert.equal(JSON.stringify(store.toPublicJSON()), storeSnapshot);
  assert.equal(JSON.stringify(product.toPublicJSON()), productSnapshot);
  assert.equal(JSON.stringify(order), orderSnapshot);

  const mutationRequests = [
    ["POST", "/api/admin/dashboard/stats", { totalRevenue: 999999 }],
    ["PUT", "/api/admin/dashboard/stats", { totalRevenue: 999999 }],
    ["PATCH", "/api/admin/dashboard/stats", { totalRevenue: 999999 }],
    ["DELETE", "/api/admin/dashboard/stats", undefined],
    ["POST", "/api/admin/dashboard", { totalRevenue: 999999 }],
  ];

  for (const [method, path, requestBody] of mutationRequests) {
    const mutationResponse = await call(path, {
      method,
      token,
      body: requestBody,
    });
    assert.equal(
      mutationResponse.status,
      404,
      `${method} ${path} should not be a dashboard endpoint`
    );
    const payload = await mutationResponse.json();
    assert.equal(payload.success, false);
    assert.match(payload.message, /Route not found/i);
  }

  assert.equal(writeCalls.length, 0);
  assert.equal(JSON.stringify(order), orderSnapshot);
});
