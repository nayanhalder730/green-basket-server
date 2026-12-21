import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import app from "../src/app.js";
import Cart from "../src/models/Cart.js";
import Order from "../src/models/Order.js";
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
// they are NOT live MongoDB integration tests.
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
  { name: "User", model: User },
  { name: "Store", model: Store },
  { name: "Product", model: Product },
  { name: "Order", model: Order },
  { name: "Cart", model: Cart },
];

const originals = {
  userFindById: User.findById,
  userFindOne: User.findOne,
  userFind: User.find,
  userCountDocuments: User.countDocuments,
  userSave: User.prototype.save,
  userSetPassword: User.prototype.setPassword,
  storeFind: Store.find,
  storeFindById: Store.findById,
  storeFindOne: Store.findOne,
  storeFindOneAndUpdate: Store.findOneAndUpdate,
  storeCountDocuments: Store.countDocuments,
  storeSave: Store.prototype.save,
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
  User.findOne = originals.userFindOne;
  User.find = originals.userFind;
  User.countDocuments = originals.userCountDocuments;
  User.prototype.save = originals.userSave;
  User.prototype.setPassword = originals.userSetPassword;
  Store.find = originals.storeFind;
  Store.findById = originals.storeFindById;
  Store.findOne = originals.storeFindOne;
  Store.findOneAndUpdate = originals.storeFindOneAndUpdate;
  Store.countDocuments = originals.storeCountDocuments;
  Store.prototype.save = originals.storeSave;

  for (const entry of originalWrites) {
    entry.model[entry.method] = entry.fn;
  }
});

function oid() {
  return new mongoose.Types.ObjectId();
}

function makeUser(role, overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);
  const { createdAt, updatedAt, ...rest } = overrides;
  const user = new User({
    _id: oid(),
    name:
      role === USER_ROLES.ADMIN
        ? "Admin User"
        : role === USER_ROLES.STORE_MANAGER
          ? "Store Manager"
          : "Customer User",
    email: `${role}-${suffix}@example.com`,
    authProvider: "local",
    role,
    isActive: true,
    assignedStoreId: null,
    ...rest,
  });

  if (createdAt !== undefined) user.createdAt = createdAt;
  if (updatedAt !== undefined) user.updatedAt = updatedAt;
  return user;
}

function makeStore(overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new Store({
    _id: oid(),
    name: "Green Basket Store",
    slug: `green-basket-store-${suffix}`,
    description: "Store used for store manager management tests.",
    logo: "https://example.com/logo.png",
    banner: "https://example.com/banner.jpg",
    address: "12 Market Road, Dhaka",
    phone: "+8801712345678",
    email: `store-${suffix}@example.com`,
    managerId: oid(),
    isActive: true,
    ...overrides,
  });
}

function validStoreBody(overrides = {}) {
  return {
    name: "Green Basket Fresh",
    slug: "green-basket-fresh",
    description: "Fresh produce and everyday essentials.",
    logo: "https://example.com/logo.png",
    banner: "https://example.com/banner.jpg",
    address: "12 Market Road, Dhaka",
    phone: "+8801712345678",
    email: "store@example.com",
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

function matchesFilter(doc, filter = {}) {
  for (const [key, expected] of Object.entries(filter)) {
    const value = doc[key];

    if (
      expected &&
      typeof expected === "object" &&
      !(expected instanceof mongoose.Types.ObjectId) &&
      !(expected instanceof Date) &&
      !Array.isArray(expected)
    ) {
      if (Object.hasOwn(expected, "$in")) {
        const allowed = expected.$in.map(String);
        if (!allowed.includes(String(value))) return false;
        continue;
      }
      if (Object.hasOwn(expected, "$ne")) {
        if (String(value) === String(expected.$ne)) return false;
        continue;
      }
      throw new Error(
        `Unsupported filter operator in test mock for key: ${key}`
      );
    }

    if (
      value instanceof mongoose.Types.ObjectId ||
      expected instanceof mongoose.Types.ObjectId
    ) {
      if (String(value) !== String(expected)) return false;
    } else if (value !== expected) {
      return false;
    }
  }
  return true;
}

function sortDocs(docs, sortSpec) {
  if (!sortSpec) return [...docs];

  const entries = Object.entries(sortSpec);
  return [...docs].sort((a, b) => {
    for (const [field, direction] of entries) {
      const left = a[field];
      const right = b[field];
      let comparison;

      if (left instanceof Date || right instanceof Date) {
        comparison =
          new Date(left ?? 0).getTime() - new Date(right ?? 0).getTime();
      } else if (typeof left === "number" && typeof right === "number") {
        comparison = left - right;
      } else {
        comparison = String(left ?? "").localeCompare(String(right ?? ""));
      }

      if (comparison !== 0) return comparison * direction;
    }
    return 0;
  });
}

function createFindQuery(executor) {
  const state = { sort: null, skip: 0, limit: null };
  const query = {
    sort(spec) {
      state.sort = spec;
      return query;
    },
    skip(value) {
      state.skip = value;
      return query;
    },
    limit(value) {
      state.limit = value;
      return query;
    },
    then(resolve, reject) {
      return Promise.resolve()
        .then(() => executor(state))
        .then(resolve, reject);
    },
  };
  return { query, state };
}

// ---------------------------------------------------------------------------
// In-memory Mongoose mocks
// ---------------------------------------------------------------------------

function installManagerMocks({
  users = [],
  stores = [],
  options = {},
} = {}) {
  const usersList = [...users];
  const storesList = [...stores];
  const calls = {
    userFindById: [],
    userFindOne: [],
    userFind: [],
    userCountDocuments: [],
    storeFind: [],
    storeFindById: [],
  };

  User.findById = async (id, projection) => {
    calls.userFindById.push({ id: String(id), projection });
    if (options.beforeUserFindById) {
      await options.beforeUserFindById(id, projection);
    }
    return usersList.find((user) => String(user._id) === String(id)) ?? null;
  };

  User.findOne = async (filter = {}, projection) => {
    calls.userFindOne.push({ filter, projection });
    if (options.beforeUserFindOne) {
      await options.beforeUserFindOne(filter, projection);
    }
    if (options.userFindOneError) {
      throw options.userFindOneError;
    }
    return usersList.find((user) => matchesFilter(user, filter)) ?? null;
  };

  User.find = (filter = {}, projection) => {
    const { query, state } = createFindQuery((queryState) => {
      if (options.userFindError) throw options.userFindError;
      let docs = usersList.filter((user) => matchesFilter(user, filter));
      docs = sortDocs(docs, queryState.sort);
      const start = queryState.skip ?? 0;
      return docs.slice(
        start,
        queryState.limit !== null ? start + queryState.limit : undefined
      );
    });
    calls.userFind.push({ filter, projection, state });
    return query;
  };

  User.countDocuments = async (filter = {}) => {
    calls.userCountDocuments.push(filter);
    if (options.beforeUserCountDocuments) {
      await options.beforeUserCountDocuments(filter);
    }
    if (options.userCountError) {
      throw options.userCountError;
    }
    if (options.userCountOverride) {
      const override = options.userCountOverride(filter);
      if (override !== undefined) return override;
    }
    return usersList.filter((user) => matchesFilter(user, filter)).length;
  };

  Store.find = (filter = {}, projection) => {
    const { query } = createFindQuery(() => {
      if (options.storeFindError) throw options.storeFindError;
      return storesList.filter((store) => matchesFilter(store, filter));
    });
    calls.storeFind.push({ filter, projection });
    return query;
  };

  Store.findById = async (id, projection) => {
    calls.storeFindById.push({ id: String(id), projection });
    if (options.storeFindByIdError) {
      throw options.storeFindByIdError;
    }
    return (
      storesList.find((store) => String(store._id) === String(id)) ?? null
    );
  };

  return { calls, users: usersList, stores: storesList };
}

function installStoreAssignmentMocks({
  users = [],
  stores = [],
  options = {},
} = {}) {
  const usersList = [...users];
  const storesList = [...stores];
  const calls = {
    userFindById: [],
    storeFindById: [],
    storeFindOne: [],
    storeFindOneAndUpdate: [],
    storeSave: [],
    storeDeleteOne: [],
    userUpdateOne: [],
  };

  User.findById = async (id) => {
    calls.userFindById.push(String(id));
    return usersList.find((user) => String(user._id) === String(id)) ?? null;
  };

  Store.findById = async (id) => {
    calls.storeFindById.push(String(id));
    if (options.storeFindByIdError) {
      throw options.storeFindByIdError;
    }
    if (options.beforeStoreFindById) {
      await options.beforeStoreFindById(id);
    }
    const store =
      storesList.find((entry) => String(entry._id) === String(id)) ?? null;
    return store ? Store.hydrate(store.toObject()) : null;
  };

  Store.findOne = async (filter = {}) => {
    calls.storeFindOne.push(filter);
    return storesList.find((store) => matchesFilter(store, filter)) ?? null;
  };

  Store.findOneAndUpdate = async (filter = {}, update = {}) => {
    calls.storeFindOneAndUpdate.push({ filter, update });
    if (options.storeFindOneAndUpdateError) {
      throw options.storeFindOneAndUpdateError;
    }

    const store = storesList.find((entry) => matchesFilter(entry, filter));
    if (!store) return null;
    Object.assign(store, update.$set || {});
    return store;
  };

  Store.prototype.save = async function () {
    calls.storeSave.push(this);
    if (options.storeSaveError) {
      throw options.storeSaveError;
    }
    if (!storesList.some((store) => String(store._id) === String(this._id))) {
      storesList.push(this);
    }
    return this;
  };

  Store.deleteOne = async (filter) => {
    calls.storeDeleteOne.push(filter);
    return { deletedCount: 1 };
  };

  User.updateOne = async (filter, update) => {
    calls.userUpdateOne.push({ filter, update });
    if (options.userUpdateOne) {
      return options.userUpdateOne(
        filter,
        update,
        calls.userUpdateOne.length - 1,
        applyUserUpdate
      );
    }

    return applyUserUpdate(filter, update);
  };

  function applyUserUpdate(filter, update) {
    const user = usersList.find((entry) => matchesFilter(entry, filter));
    if (!user) return { matchedCount: 0, modifiedCount: 0 };

    const fields = update?.$set || {};
    const changed = Object.entries(fields).some(([field, value]) => {
      const current = user[field];
      return String(current ?? "") !== String(value ?? "");
    });
    Object.assign(user, fields);
    return {
      matchedCount: 1,
      modifiedCount: changed ? 1 : 0,
    };
  }

  return { calls, users: usersList, stores: storesList };
}

function installWriteSpies() {
  const calls = [];

  for (const target of writeSpyTargets) {
    for (const method of WRITE_METHODS) {
      if (typeof target.model[method] !== "function") continue;
      target.model[method] = async (...args) => {
        calls.push({ model: target.name, method, args });
        throw new Error(
          `Unexpected ${target.name}.${method} write during test request.`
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

test("HTTP admin manager endpoints enforce authentication, active admin role, and ignore client-supplied role hints", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const customer = makeUser(USER_ROLES.CUSTOMER);
  const manager = makeUser(USER_ROLES.STORE_MANAGER);
  const inactiveAdmin = makeUser(USER_ROLES.ADMIN, { isActive: false });

  const mocks = installManagerMocks({
    users: [admin, customer, manager, inactiveAdmin],
    stores: [],
  });
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const managerId = String(manager._id);
  const endpoints = [
    { method: "GET", path: "/api/admin/managers" },
    { method: "GET", path: `/api/admin/managers/${managerId}` },
    {
      method: "POST",
      path: "/api/admin/managers",
      body: {
        name: "Blocked Manager",
        email: "blocked@example.com",
        password: "Password1",
      },
    },
    {
      method: "PATCH",
      path: `/api/admin/managers/${managerId}/status`,
      body: { isActive: false },
    },
  ];

  for (const endpoint of endpoints) {
    const anonymous = await call(endpoint.path, endpoint);
    assert.equal(anonymous.status, 401, `${endpoint.method} anonymous`);
    assert.equal((await anonymous.json()).success, false);

    const invalidToken = await call(endpoint.path, {
      ...endpoint,
      token: "not-a-valid-token",
    });
    assert.equal(invalidToken.status, 401, `${endpoint.method} invalid token`);

    for (const [label, user] of [
      ["customer", customer],
      ["store manager", manager],
      ["inactive admin", inactiveAdmin],
    ]) {
      const response = await call(endpoint.path, {
        ...endpoint,
        token: signAccessToken(user),
      });
      assert.equal(
        response.status,
        403,
        `${endpoint.method} ${label} should be rejected`
      );
      assert.equal((await response.json()).success, false);
    }

    // Client-supplied role hints must never bypass database-backed checks.
    const spoofedCustomer = await call(
      `${endpoint.path}?role=admin&userId=${admin._id}`,
      {
        ...endpoint,
        token: signAccessToken(customer),
        headers: { "x-user-role": "admin", "x-user-id": String(admin._id) },
      }
    );
    assert.equal(spoofedCustomer.status, 403, `${endpoint.method} spoofed`);
  }

  // Denied requests must never reach controller queries or writes.
  assert.equal(mocks.calls.userFind.length, 0);
  assert.equal(mocks.calls.userFindOne.length, 0);
  assert.equal(mocks.calls.userCountDocuments.length, 0);
  assert.equal(mocks.calls.storeFind.length, 0);
  assert.equal(mocks.calls.storeFindById.length, 0);
  assert.equal(writeCalls.length, 0);

  // Active admin access succeeds.
  const authorized = await call("/api/admin/managers", {
    token: signAccessToken(admin),
  });
  assert.equal(authorized.status, 200);
  const authorizedBody = await authorized.json();
  assert.equal(authorizedBody.success, true);
  assert.equal(authorizedBody.data.managers.length, 1);
  assert.equal(
    authorizedBody.data.managers[0].id,
    String(manager._id)
  );
  assert.equal(authorizedBody.data.managers[0].role, "store_manager");
});

// ---------------------------------------------------------------------------
// Manager listing
// ---------------------------------------------------------------------------

test("HTTP GET /api/admin/managers lists only store managers newest first with pagination and assigned store summaries", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const customer = makeUser(USER_ROLES.CUSTOMER);
  const store = makeStore({ name: "Assigned Store" });

  const oldestManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Oldest Manager",
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const secondManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Second Manager",
    createdAt: new Date("2026-02-01T00:00:00.000Z"),
    isActive: false,
  });
  const assignedManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Assigned Manager",
    createdAt: new Date("2026-03-01T00:00:00.000Z"),
    assignedStoreId: store._id,
    passwordHash: "$2b$12$SECRETMANAGERHASH",
    googleId: "manager-google-secret",
  });
  const newestManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Newest Manager",
    createdAt: new Date("2026-04-01T00:00:00.000Z"),
  });

  const mocks = installManagerMocks({
    users: [
      admin,
      customer,
      oldestManager,
      secondManager,
      assignedManager,
      newestManager,
    ],
    stores: [store],
  });
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const response = await call("/api/admin/managers", {
    token: signAccessToken(admin),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.managers.length, 4);
  assert.deepEqual(
    body.data.managers.map((manager) => manager.name),
    ["Newest Manager", "Assigned Manager", "Second Manager", "Oldest Manager"]
  );
  assert.ok(
    body.data.managers.every((manager) => manager.role === "store_manager")
  );
  assert.ok(
    !body.data.managers.some(
      (manager) =>
        manager.email === admin.email || manager.email === customer.email
    )
  );

  const assigned = body.data.managers.find(
    (manager) => manager.id === String(assignedManager._id)
  );
  assert.deepEqual(assigned.assignedStore, {
    id: String(store._id),
    name: "Assigned Store",
    slug: store.slug,
    logo: "https://example.com/logo.png",
    isActive: true,
  });
  assert.equal(assigned.assignedStoreId, String(store._id));

  const unassigned = body.data.managers.find(
    (manager) => manager.id === String(newestManager._id)
  );
  assert.equal(unassigned.assignedStore, null);
  assert.equal(unassigned.assignedStoreId, null);

  assert.deepEqual(body.data.pagination, {
    page: 1,
    limit: 10,
    total: 4,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });

  assert.deepEqual(mocks.calls.userFind[0].filter, {
    role: "store_manager",
  });
  assert.deepEqual(mocks.calls.userFind[0].state.sort, {
    createdAt: -1,
    _id: -1,
  });
  assert.equal(mocks.calls.userFind[0].state.skip, 0);
  assert.equal(mocks.calls.userFind[0].state.limit, 10);
  assert.deepEqual(mocks.calls.userCountDocuments, [
    { role: "store_manager" },
  ]);
  assert.equal(mocks.calls.storeFind.length, 1);
  assert.deepEqual(mocks.calls.storeFind[0].filter, {
    _id: { $in: [String(store._id)] },
  });

  assertNoForbiddenKeys(body);
  assertNoSecretValues(body, ["$2b$12$SECRETMANAGERHASH", "manager-google-secret"]);
  assert.equal(writeCalls.length, 0);
});

test("HTTP GET /api/admin/managers supports pagination, empty results, and active/inactive filtering", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const managers = [1, 2, 3, 4, 5].map((index) =>
    makeUser(USER_ROLES.STORE_MANAGER, {
      name: `Manager ${index}`,
      isActive: index % 2 === 1,
      createdAt: new Date(`2026-0${index}-01T00:00:00.000Z`),
    })
  );

  const mocks = installManagerMocks({ users: [admin, ...managers] });
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  const pageResponse = await call(
    "/api/admin/managers?page=2&limit=2",
    { token }
  );
  assert.equal(pageResponse.status, 200);
  const pageBody = await pageResponse.json();
  assert.deepEqual(
    pageBody.data.managers.map((manager) => manager.name),
    ["Manager 3", "Manager 2"]
  );
  assert.deepEqual(pageBody.data.pagination, {
    page: 2,
    limit: 2,
    total: 5,
    totalPages: 3,
    hasNextPage: true,
    hasPreviousPage: true,
  });
  assert.equal(mocks.calls.userFind[0].state.skip, 2);
  assert.equal(mocks.calls.userFind[0].state.limit, 2);

  const activeResponse = await call(
    "/api/admin/managers?isActive=true&page=1&limit=10",
    { token }
  );
  assert.equal(activeResponse.status, 200);
  const activeBody = await activeResponse.json();
  assert.deepEqual(
    activeBody.data.managers.map((manager) => manager.name),
    ["Manager 5", "Manager 3", "Manager 1"]
  );
  assert.ok(activeBody.data.managers.every((manager) => manager.isActive === true));
  assert.deepEqual(mocks.calls.userFind[1].filter, {
    role: "store_manager",
    isActive: true,
  });
  assert.deepEqual(mocks.calls.userCountDocuments[1], {
    role: "store_manager",
    isActive: true,
  });

  const inactiveResponse = await call(
    "/api/admin/managers?isActive=false",
    { token }
  );
  assert.equal(inactiveResponse.status, 200);
  const inactiveBody = await inactiveResponse.json();
  assert.deepEqual(
    inactiveBody.data.managers.map((manager) => manager.name),
    ["Manager 4", "Manager 2"]
  );
  assert.ok(
    inactiveBody.data.managers.every((manager) => manager.isActive === false)
  );
  assert.deepEqual(mocks.calls.userFind[2].filter, {
    role: "store_manager",
    isActive: false,
  });

  // Empty database result: no assigned-store lookup, valid zero pagination.
  const emptyMocks = installManagerMocks({ users: [admin] });
  const emptyResponse = await call("/api/admin/managers", { token });
  assert.equal(emptyResponse.status, 200);
  const emptyBody = await emptyResponse.json();
  assert.deepEqual(emptyBody.data.managers, []);
  assert.deepEqual(emptyBody.data.pagination, {
    page: 1,
    limit: 10,
    total: 0,
    totalPages: 0,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.equal(emptyMocks.calls.storeFind.length, 0);
  assert.equal(emptyMocks.calls.userFind.length, 1);
});

test("HTTP GET /api/admin/managers rejects invalid pagination, filter values, unknown parameters, and operator injection without DB access", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const mocks = installManagerMocks({ users: [admin] });
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  const invalidQueries = [
    "page=0",
    "page=-1",
    "page=abc",
    "page=1.5",
    "page=1&page=2",
    "limit=0",
    "limit=51",
    "limit=abc",
    "limit=1&limit=2",
    "isActive=yes",
    "isActive=1",
    "isActive=TRUE",
    "isActive=",
    "isActive=true&isActive=false",
    "role=admin",
    "assignedStoreId=507f1f77bcf86cd799439011",
    "isActive[$ne]=false",
    "page[$gt]=0",
    "unexpected=value",
  ];

  for (const query of invalidQueries) {
    const response = await call(`/api/admin/managers?${query}`, { token });
    assert.equal(response.status, 400, `expected 400 for query: ${query}`);
    const body = await response.json();
    assert.equal(body.success, false, `expected failure for query: ${query}`);
  }

  assert.equal(mocks.calls.userFind.length, 0);
  assert.equal(mocks.calls.userCountDocuments.length, 0);
  assert.equal(mocks.calls.storeFind.length, 0);
  assert.equal(mocks.calls.storeFindById.length, 0);
});

// ---------------------------------------------------------------------------
// Manager details
// ---------------------------------------------------------------------------

test("HTTP GET /api/admin/managers/:id returns safe profile information and assigned store summary", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore({ name: "Manager Store" });
  const manager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Detailed Manager",
    phone: "+8801712345678",
    avatarUrl: "https://example.com/avatar.png",
    assignedStoreId: store._id,
    passwordHash: "$2b$12$DETAILSECRETPASSWORDHASH",
    googleId: "detail-google-secret",
    refreshTokens: [{ tokenHash: "detail-refresh-secret" }],
  });

  const mocks = installManagerMocks({
    users: [admin, manager],
    stores: [store],
  });
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const response = await call(`/api/admin/managers/${manager._id}`, {
    token: signAccessToken(admin),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.manager.id, String(manager._id));
  assert.equal(body.data.manager.name, "Detailed Manager");
  assert.equal(body.data.manager.email, manager.email);
  assert.equal(body.data.manager.role, "store_manager");
  assert.equal(body.data.manager.isActive, true);
  assert.equal(body.data.manager.phone, "+8801712345678");
  assert.equal(body.data.manager.avatarUrl, "https://example.com/avatar.png");
  assert.equal(body.data.manager.assignedStoreId, String(store._id));
  assert.deepEqual(body.data.manager.assignedStore, {
    id: String(store._id),
    name: "Manager Store",
    slug: store.slug,
    logo: "https://example.com/logo.png",
    isActive: true,
  });

  assert.deepEqual(mocks.calls.userFindOne[0].filter, {
    _id: String(manager._id),
    role: "store_manager",
  });
  assert.deepEqual(mocks.calls.storeFindById, [
    { id: String(store._id), projection: "name slug logo isActive" },
  ]);

  assertNoForbiddenKeys(body);
  assertNoSecretValues(body, [
    "$2b$12$DETAILSECRETPASSWORDHASH",
    "detail-google-secret",
    "detail-refresh-secret",
  ]);
  assert.equal(writeCalls.length, 0);
});

test("HTTP GET /api/admin/managers/:id returns null assignedStore for an unassigned manager", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const manager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Unassigned Manager",
    assignedStoreId: null,
  });
  const mocks = installManagerMocks({ users: [admin, manager] });

  const call = createHttpClient(await startTestServer(t));
  const response = await call(`/api/admin/managers/${manager._id}`, {
    token: signAccessToken(admin),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.manager.id, String(manager._id));
  assert.equal(body.data.manager.assignedStoreId, null);
  assert.equal(body.data.manager.assignedStore, null);
  assert.equal(mocks.calls.storeFindById.length, 0);
});

test("HTTP GET /api/admin/managers/:id rejects missing and non-manager accounts without exposing details", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const otherAdmin = makeUser(USER_ROLES.ADMIN, { name: "Other Admin" });
  const customer = makeUser(USER_ROLES.CUSTOMER, { name: "Plain Customer" });
  const missingId = String(oid());
  const mocks = installManagerMocks({
    users: [admin, otherAdmin, customer],
  });
  const writeCalls = installWriteSpies();

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  for (const targetId of [missingId, String(otherAdmin._id), String(customer._id)]) {
    const response = await call(`/api/admin/managers/${targetId}`, { token });
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.deepEqual(body, {
      success: false,
      message: "Store manager not found.",
    });
  }

  assert.equal(mocks.calls.userFindOne.length, 3);
  assert.ok(
    mocks.calls.userFindOne.every(
      (callEntry) => callEntry.filter.role === "store_manager"
    )
  );
  assert.equal(mocks.calls.storeFindById.length, 0);
  assert.equal(writeCalls.length, 0);
});

test("HTTP GET /api/admin/managers/:id rejects invalid IDs before database access", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const mocks = installManagerMocks({ users: [admin] });
  const writeCalls = installWriteSpies();
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  for (const badId of [
    "not-an-object-id",
    "123",
    "507f1f77bcf86cd79943901",
    "zzzzzzzzzzzzzzzzzzzzzzzz",
  ]) {
    const response = await call(`/api/admin/managers/${badId}`, { token });
    assert.equal(response.status, 400, `expected 400 for id: ${badId}`);
    const body = await response.json();
    assert.equal(body.success, false);
  }

  // Only the authentication middleware may look up the admin account.
  assert.equal(mocks.calls.userFindById.length, 4);
  assert.ok(
    mocks.calls.userFindById.every(
      (callEntry) => callEntry.id === String(admin._id)
    )
  );
  assert.equal(mocks.calls.userFindOne.length, 0);
  assert.equal(mocks.calls.storeFindById.length, 0);
  assert.equal(writeCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Manager creation
// ---------------------------------------------------------------------------

test("HTTP POST /api/admin/managers creates a store manager with forced role, bcrypt-hashed password, default active status, and safe response", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const mocks = installManagerMocks({ users: [admin] });
  const writeCalls = installWriteSpies();
  let createdUser = null;
  let savedCount = 0;

  User.prototype.save = async function () {
    savedCount += 1;
    createdUser = this;
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const response = await call("/api/admin/managers", {
    method: "POST",
    token: signAccessToken(admin),
    body: {
      name: "  Nabila Manager  ",
      email: "  Nabila.Manager@Example.com ",
      password: "Password1",
    },
  });

  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.message, "Store manager created successfully.");
  assert.equal(body.data.manager.name, "Nabila Manager");
  assert.equal(body.data.manager.email, "nabila.manager@example.com");
  assert.equal(body.data.manager.role, "store_manager");
  assert.equal(body.data.manager.isActive, true);
  assert.equal(body.data.manager.assignedStoreId, null);
  assert.equal(body.data.manager.assignedStore, null);

  assert.equal(savedCount, 1);
  assert.ok(createdUser);
  assert.equal(createdUser.role, "store_manager");
  assert.equal(createdUser.isActive, true);
  assert.equal(createdUser.authProvider, "local");
  assert.equal(createdUser.email, "nabila.manager@example.com");
  assert.equal(createdUser.name, "Nabila Manager");
  assert.equal(createdUser.assignedStoreId, null);
  assert.ok(createdUser.passwordHash);
  assert.notEqual(createdUser.passwordHash, "Password1");
  assert.match(createdUser.passwordHash, /^\$2[aby]\$/);
  assert.equal(await createdUser.comparePassword("Password1"), true);
  assert.equal(await createdUser.comparePassword("WrongPassword1"), false);

  assert.deepEqual(mocks.calls.userFindOne, [
    {
      filter: { email: "nabila.manager@example.com" },
      projection: undefined,
    },
  ]);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(writeCalls.length, 0);
  assertNoForbiddenKeys(body);
  assertNoSecretValues(body, [createdUser.passwordHash, "Password1"]);
});

test("HTTP POST /api/admin/managers rejects admin and arbitrary roles, accepts store_manager only as forced role, and rejects unknown fields", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const mocks = installManagerMocks({ users: [admin] });
  const writeCalls = installWriteSpies();
  let passwordSetCount = 0;
  let savedUsers = [];

  User.prototype.setPassword = async function () {
    passwordSetCount += 1;
    this.passwordHash = "hashed-test-password";
    return this;
  };
  User.prototype.save = async function () {
    savedUsers.push(this);
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const baseBody = {
    name: "Role Test Manager",
    email: "role-test@example.com",
    password: "Password1",
  };

  const rejectedRoles = [
    { role: "admin", status: 403 },
    { role: "customer", status: 400 },
    { role: "superadmin", status: 400 },
    { role: null, status: 400 },
    { role: "", status: 400 },
    { role: { $ne: null }, status: 400 },
    { role: ["store_manager"], status: 400 },
  ];

  for (const { role, status } of rejectedRoles) {
    const response = await call("/api/admin/managers", {
      method: "POST",
      token,
      body: { ...baseBody, role },
    });
    assert.equal(
      response.status,
      status,
      `unexpected status for role: ${JSON.stringify(role)}`
    );
    const body = await response.json();
    assert.equal(body.success, false);
  }

  assert.equal(mocks.calls.userFindOne.length, 0);
  assert.equal(passwordSetCount, 0);
  assert.equal(savedUsers.length, 0);

  // Supplying the intended role is accepted but the backend still forces it.
  const acceptedRole = await call("/api/admin/managers", {
    method: "POST",
    token,
    body: { ...baseBody, role: "store_manager" },
  });
  assert.equal(acceptedRole.status, 201);
  const acceptedBody = await acceptedRole.json();
  assert.equal(acceptedBody.data.manager.role, "store_manager");
  assert.equal(savedUsers.length, 1);
  assert.equal(savedUsers[0].role, "store_manager");
  assert.equal(passwordSetCount, 1);
  assert.equal(mocks.calls.userFindOne.length, 1);

  const unknownFields = [
    { isActive: false },
    { assignedStoreId: String(oid()) },
    { authProvider: "google" },
    { googleId: "google-id-injection" },
    { passwordHash: "injected-hash" },
    { refreshTokens: [] },
    { _id: String(oid()) },
    { unexpected: true },
  ];

  for (const extra of unknownFields) {
    const response = await call("/api/admin/managers", {
      method: "POST",
      token,
      body: { ...baseBody, ...extra },
    });
    assert.equal(
      response.status,
      400,
      `expected 400 for extra field: ${Object.keys(extra)[0]}`
    );
    const body = await response.json();
    assert.equal(body.success, false);
  }

  // Unknown fields are rejected before duplicate lookup, hashing, or saving.
  assert.equal(mocks.calls.userFindOne.length, 1);
  assert.equal(passwordSetCount, 1);
  assert.equal(savedUsers.length, 1);
  assert.equal(savedUsers[0].role, "store_manager");
  assert.equal(writeCalls.length, 0);
});

test("HTTP POST /api/admin/managers rejects duplicate emails safely and handles duplicate-key races", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const existing = makeUser(USER_ROLES.CUSTOMER, {
    email: "existing@example.com",
    passwordHash: "$2b$12$EXISTINGUSERSECRET",
  });
  const mocks = installManagerMocks({ users: [admin, existing] });
  const writeCalls = installWriteSpies();
  let passwordSetCount = 0;
  let savedCount = 0;

  User.prototype.setPassword = async function () {
    passwordSetCount += 1;
    this.passwordHash = "hashed-test-password";
    return this;
  };
  User.prototype.save = async function () {
    savedCount += 1;
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const requestBody = {
    name: "Duplicate Manager",
    email: "Existing@Example.com",
    password: "Password1",
  };

  const duplicate = await call("/api/admin/managers", {
    method: "POST",
    token,
    body: requestBody,
  });
  assert.equal(duplicate.status, 409);
  const duplicateBody = await duplicate.json();
  assert.deepEqual(duplicateBody, {
    success: false,
    message: "An account with this email already exists.",
  });
  assert.deepEqual(mocks.calls.userFindOne[0].filter, {
    email: "existing@example.com",
  });
  assert.equal(passwordSetCount, 0);
  assert.equal(savedCount, 0);
  assertNoSecretValues(duplicateBody, [
    "$2b$12$EXISTINGUSERSECRET",
    "Existing@Example.com",
    "existing@example.com",
  ]);

  // Simulate a unique-index race after the pre-check passes.
  installManagerMocks({ users: [admin] });
  User.prototype.save = async function () {
    savedCount += 1;
    const error = new Error(
      "E11000 duplicate key error collection: users index: email_1 dup key: { email: \"existing@example.com\" }"
    );
    error.code = 11000;
    error.keyPattern = { email: 1 };
    throw error;
  };

  const raced = await call("/api/admin/managers", {
    method: "POST",
    token,
    body: requestBody,
  });
  assert.equal(raced.status, 409);
  const racedBody = await raced.json();
  assert.deepEqual(racedBody, {
    success: false,
    message: "An account with this email already exists.",
  });
  assert.equal(passwordSetCount, 1);
  assert.equal(savedCount, 1);
  assertNoSecretValues(racedBody, ["E11000", "duplicate key", "users index"]);
  assert.equal(writeCalls.length, 0);
});

test("HTTP POST /api/admin/managers rejects missing or invalid fields before database access", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const mocks = installManagerMocks({ users: [admin] });
  const writeCalls = installWriteSpies();
  let passwordSetCount = 0;
  let savedCount = 0;

  User.prototype.setPassword = async function () {
    passwordSetCount += 1;
    this.passwordHash = "hashed-test-password";
    return this;
  };
  User.prototype.save = async function () {
    savedCount += 1;
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const validBody = {
    name: "Valid Manager",
    email: "valid.manager@example.com",
    password: "Password1",
  };

  const invalidBodies = [
    {},
    { email: validBody.email, password: validBody.password },
    { name: validBody.name, password: validBody.password },
    { name: validBody.name, email: validBody.email },
    { ...validBody, name: "A" },
    { ...validBody, name: "A".repeat(81) },
    { ...validBody, name: 123 },
    { ...validBody, email: "not-an-email" },
    { ...validBody, email: { $ne: null } },
    { ...validBody, email: 123 },
    { ...validBody, password: "Ab1" },
    { ...validBody, password: "password1" },
    { ...validBody, password: "PASSWORD1" },
    { ...validBody, password: 123456 },
  ];

  for (const body of invalidBodies) {
    const response = await call("/api/admin/managers", {
      method: "POST",
      token,
      body,
    });
    assert.equal(
      response.status,
      400,
      `expected 400 for body: ${JSON.stringify(body)}`
    );
    const payload = await response.json();
    assert.equal(payload.success, false);
  }

  // Missing body entirely is also rejected.
  const emptyBodyResponse = await call("/api/admin/managers", {
    method: "POST",
    token,
  });
  assert.equal(emptyBodyResponse.status, 400);

  assert.equal(mocks.calls.userFindOne.length, 0);
  assert.equal(passwordSetCount, 0);
  assert.equal(savedCount, 0);
  assert.equal(writeCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Manager activation / deactivation
// ---------------------------------------------------------------------------

test("HTTP PATCH /api/admin/managers/:id/status activates an inactive store manager", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore({ name: "Reactivation Store" });
  const manager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Inactive Manager",
    email: "inactive.manager@example.com",
    isActive: false,
    assignedStoreId: store._id,
  });
  const mocks = installManagerMocks({
    users: [admin, manager],
    stores: [store],
  });
  const writeCalls = installWriteSpies();
  const savedManagers = [];

  User.prototype.save = async function () {
    savedManagers.push(this);
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const response = await call(
    `/api/admin/managers/${manager._id}/status`,
    {
      method: "PATCH",
      token: signAccessToken(admin),
      body: { isActive: true },
    }
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.message, "Store manager activated successfully.");
  assert.equal(body.data.manager.isActive, true);
  assert.equal(body.data.manager.name, "Inactive Manager");
  assert.equal(body.data.manager.email, "inactive.manager@example.com");
  assert.equal(body.data.manager.role, "store_manager");
  assert.equal(body.data.manager.assignedStoreId, String(store._id));
  assert.equal(body.data.manager.assignedStore.id, String(store._id));

  assert.equal(manager.isActive, true);
  assert.equal(manager.name, "Inactive Manager");
  assert.equal(manager.email, "inactive.manager@example.com");
  assert.equal(manager.role, "store_manager");
  assert.equal(String(manager.assignedStoreId), String(store._id));
  assert.equal(savedManagers.length, 1);
  assert.equal(savedManagers[0], manager);

  assert.deepEqual(mocks.calls.userFindOne[0].filter, {
    _id: String(manager._id),
    role: "store_manager",
  });
  assert.equal(mocks.calls.storeFindById.length, 1);
  assert.equal(writeCalls.length, 0);
  assertNoForbiddenKeys(body);
});

test("HTTP PATCH /api/admin/managers/:id/status deactivates a manager without deleting or transferring stores or business data", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore({ name: "Preserved Store" });
  const manager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Active Manager",
    email: "active.manager@example.com",
    isActive: true,
    assignedStoreId: store._id,
  });
  store.managerId = manager._id;

  const mocks = installManagerMocks({
    users: [admin, manager],
    stores: [store],
  });
  const writeCalls = installWriteSpies();
  const savedManagers = [];
  let storeSaved = false;

  User.prototype.save = async function () {
    savedManagers.push(this);
    return this;
  };
  Store.prototype.save = async function () {
    storeSaved = true;
    throw new Error("deactivation must not save the store");
  };

  const storeSnapshot = JSON.stringify(store.toPublicJSON());
  const managerSnapshot = JSON.stringify(manager.toPublicJSON());

  const call = createHttpClient(await startTestServer(t));
  const response = await call(
    `/api/admin/managers/${manager._id}/status`,
    {
      method: "PATCH",
      token: signAccessToken(admin),
      body: { isActive: false },
    }
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.message, "Store manager deactivated successfully.");
  assert.equal(body.data.manager.isActive, false);
  assert.equal(body.data.manager.assignedStoreId, String(store._id));
  assert.deepEqual(body.data.manager.assignedStore, {
    id: String(store._id),
    name: "Preserved Store",
    slug: store.slug,
    logo: "https://example.com/logo.png",
    isActive: true,
  });

  assert.equal(manager.isActive, false);
  assert.equal(savedManagers.length, 1);
  assert.equal(String(manager.assignedStoreId), String(store._id));

  // Store, products, orders, and other business records are untouched.
  assert.equal(storeSaved, false);
  assert.equal(writeCalls.length, 0);
  assert.equal(JSON.stringify(store.toPublicJSON()), storeSnapshot);
  assert.equal(String(store.managerId), String(manager._id));
  assert.equal(store.isActive, true);
  assert.equal(mocks.calls.storeFindById.length, 1);
  assertNoForbiddenKeys(body);

  // Only isActive changed on the manager document.
  const previousManager = JSON.parse(managerSnapshot);
  const currentManager = manager.toPublicJSON();
  delete previousManager.isActive;
  delete previousManager.createdAt;
  delete previousManager.updatedAt;
  delete currentManager.isActive;
  delete currentManager.createdAt;
  delete currentManager.updatedAt;
  assert.deepEqual(currentManager, previousManager);
});

test("HTTP PATCH /api/admin/managers/:id/status handles repeated activation and deactivation idempotently", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const activeManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Already Active",
    isActive: true,
  });
  const inactiveManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Already Inactive",
    isActive: false,
  });
  const mocks = installManagerMocks({
    users: [admin, activeManager, inactiveManager],
  });
  const writeCalls = installWriteSpies();
  let savedCount = 0;

  User.prototype.save = async function () {
    savedCount += 1;
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  const repeatActive = await call(
    `/api/admin/managers/${activeManager._id}/status`,
    { method: "PATCH", token, body: { isActive: true } }
  );
  assert.equal(repeatActive.status, 200);
  const repeatActiveBody = await repeatActive.json();
  assert.equal(repeatActiveBody.message, "Store manager is already active.");
  assert.equal(repeatActiveBody.data.manager.isActive, true);

  const repeatInactive = await call(
    `/api/admin/managers/${inactiveManager._id}/status`,
    { method: "PATCH", token, body: { isActive: false } }
  );
  assert.equal(repeatInactive.status, 200);
  const repeatInactiveBody = await repeatInactive.json();
  assert.equal(
    repeatInactiveBody.message,
    "Store manager is already inactive."
  );
  assert.equal(repeatInactiveBody.data.manager.isActive, false);

  assert.equal(savedCount, 0);
  assert.equal(activeManager.isActive, true);
  assert.equal(inactiveManager.isActive, false);
  assert.equal(mocks.calls.userFindOne.length, 2);
  assert.equal(mocks.calls.storeFindById.length, 0);
  assert.equal(writeCalls.length, 0);
  assertNoForbiddenKeys(repeatActiveBody);
  assertNoForbiddenKeys(repeatInactiveBody);
});

test("HTTP PATCH /api/admin/managers/:id/status rejects invalid payloads and never changes other account fields", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const manager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Protected Manager",
    email: "protected.manager@example.com",
    isActive: true,
  });
  const mocks = installManagerMocks({ users: [admin, manager] });
  const writeCalls = installWriteSpies();
  let savedCount = 0;

  User.prototype.save = async function () {
    savedCount += 1;
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  const invalidPayloads = [
    {},
    { isActive: "false" },
    { isActive: 0 },
    { isActive: null },
    { isActive: [] },
    { isActive: false, role: "admin" },
    { isActive: false, email: "changed@example.com" },
    { isActive: false, password: "Password1" },
    { isActive: false, name: "Changed Name" },
    { role: "admin" },
    { isActive: false, assignedStoreId: String(oid()) },
  ];

  for (const body of invalidPayloads) {
    const response = await call(
      `/api/admin/managers/${manager._id}/status`,
      { method: "PATCH", token, body }
    );
    assert.equal(
      response.status,
      400,
      `expected 400 for payload: ${JSON.stringify(body)}`
    );
    const payload = await response.json();
    assert.equal(payload.success, false);
  }

  const missingBody = await call(
    `/api/admin/managers/${manager._id}/status`,
    { method: "PATCH", token }
  );
  assert.equal(missingBody.status, 400);

  const invalidId = await call("/api/admin/managers/not-an-id/status", {
    method: "PATCH",
    token,
    body: { isActive: false },
  });
  assert.equal(invalidId.status, 400);

  // Body/id validation happens before any manager lookup or save.
  assert.equal(mocks.calls.userFindOne.length, 0);
  assert.equal(savedCount, 0);
  assert.equal(manager.isActive, true);
  assert.equal(manager.name, "Protected Manager");
  assert.equal(manager.email, "protected.manager@example.com");
  assert.equal(manager.role, "store_manager");
  assert.equal(writeCalls.length, 0);
});

test("HTTP PATCH /api/admin/managers/:id/status cannot modify customer, admin, or missing accounts", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const otherAdmin = makeUser(USER_ROLES.ADMIN, {
    name: "Other Admin",
    isActive: true,
  });
  const customer = makeUser(USER_ROLES.CUSTOMER, {
    name: "Customer Account",
    isActive: true,
  });
  const missingId = String(oid());
  const mocks = installManagerMocks({
    users: [admin, otherAdmin, customer],
  });
  const writeCalls = installWriteSpies();
  let savedCount = 0;

  User.prototype.save = async function () {
    savedCount += 1;
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  for (const targetId of [
    String(admin._id),
    String(otherAdmin._id),
    String(customer._id),
    missingId,
  ]) {
    const response = await call(
      `/api/admin/managers/${targetId}/status`,
      { method: "PATCH", token, body: { isActive: false } }
    );
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.deepEqual(body, {
      success: false,
      message: "Store manager not found.",
    });
  }

  assert.equal(mocks.calls.userFindOne.length, 4);
  assert.ok(
    mocks.calls.userFindOne.every(
      (callEntry) =>
        callEntry.filter.role === "store_manager" &&
        typeof callEntry.filter._id === "string"
    )
  );
  assert.equal(mocks.calls.storeFindById.length, 0);
  assert.equal(savedCount, 0);
  assert.equal(admin.isActive, true);
  assert.equal(otherAdmin.isActive, true);
  assert.equal(customer.isActive, true);
  assert.equal(writeCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Store assignment / reassignment (existing admin Store APIs reused)
// ---------------------------------------------------------------------------

test("HTTP admin store APIs assign and reassign store managers while synchronizing Store.managerId and User.assignedStoreId", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  // Assign a free manager to a newly created store.
  const creationManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Creation Manager",
    assignedStoreId: null,
  });
  const creationMocks = installStoreAssignmentMocks({
    users: [admin, creationManager],
    stores: [],
  });

  const created = await call("/api/stores", {
    method: "POST",
    token,
    body: {
      ...validStoreBody(),
      managerId: String(creationManager._id),
    },
  });

  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.success, true);
  assert.equal(
    createdBody.data.store.managerId,
    String(creationManager._id)
  );
  assert.equal(creationMocks.calls.storeSave.length, 1);
  const createdStore = creationMocks.calls.storeSave[0];
  assert.equal(String(createdStore.managerId), String(creationManager._id));
  assert.deepEqual(creationMocks.calls.storeFindOne, [
    { managerId: String(creationManager._id) },
  ]);
  assert.deepEqual(creationMocks.calls.userUpdateOne, [
    {
      filter: {
        _id: String(creationManager._id),
        role: "store_manager",
        isActive: true,
        assignedStoreId: null,
      },
      update: { $set: { assignedStoreId: createdStore._id } },
    },
  ]);
  assert.equal(
    String(creationManager.assignedStoreId),
    String(createdStore._id)
  );
  assert.equal(creationMocks.calls.storeDeleteOne.length, 0);

  // Reassign an existing store to a different free manager.
  const freeManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Replacement Manager",
    assignedStoreId: null,
  });
  const existingStore = makeStore({
    name: "Existing Store",
  });
  const previousManager = makeUser(USER_ROLES.STORE_MANAGER, {
    name: "Previous Manager",
    assignedStoreId: existingStore._id,
  });
  existingStore.managerId = previousManager._id;
  const reassignmentMocks = installStoreAssignmentMocks({
    users: [admin, previousManager, freeManager],
    stores: [existingStore],
  });

  const reassigned = await call(`/api/stores/${existingStore._id}`, {
    method: "PATCH",
    token,
    body: { managerId: String(freeManager._id) },
  });

  assert.equal(reassigned.status, 200);
  const reassignedBody = await reassigned.json();
  assert.equal(reassignedBody.success, true);
  assert.equal(
    reassignedBody.data.store.managerId,
    String(freeManager._id)
  );
  assert.equal(String(existingStore.managerId), String(freeManager._id));
  assert.equal(
    String(freeManager.assignedStoreId),
    String(existingStore._id)
  );
  assert.equal(previousManager.assignedStoreId, null);
  assert.equal(reassignmentMocks.calls.storeSave.length, 0);
  assert.equal(reassignmentMocks.calls.storeFindOneAndUpdate.length, 1);
  assert.deepEqual(
    reassignmentMocks.calls.storeFindOneAndUpdate[0].filter,
    {
      _id: String(existingStore._id),
      managerId: String(previousManager._id),
    }
  );
  assert.equal(
    String(
      reassignmentMocks.calls.storeFindOneAndUpdate[0].update.$set.managerId
    ),
    String(freeManager._id)
  );
  assert.equal(reassignmentMocks.calls.userUpdateOne.length, 2);
  assert.deepEqual(reassignmentMocks.calls.userUpdateOne[0], {
    filter: {
      _id: String(freeManager._id),
      role: "store_manager",
      isActive: true,
      assignedStoreId: null,
    },
    update: { $set: { assignedStoreId: existingStore._id } },
  });
  assert.deepEqual(reassignmentMocks.calls.userUpdateOne[1], {
    filter: {
      _id: String(previousManager._id),
      role: "store_manager",
      assignedStoreId: existingStore._id,
    },
    update: { $set: { assignedStoreId: null } },
  });
});

test("HTTP store reassignment rejects a failed new-manager claim without changing either assignment", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore();
  const previousManager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: store._id,
  });
  const nextManager = makeUser(USER_ROLES.STORE_MANAGER);
  store.managerId = previousManager._id;

  const mocks = installStoreAssignmentMocks({
    users: [admin, previousManager, nextManager],
    stores: [store],
    options: {
      userUpdateOne(_filter, _update, index) {
        return index === 0
          ? { matchedCount: 0, modifiedCount: 0 }
          : { matchedCount: 1, modifiedCount: 1 };
      },
    },
  });

  const call = createHttpClient(await startTestServer(t));
  const response = await call(`/api/stores/${store._id}`, {
    method: "PATCH",
    token: signAccessToken(admin),
    body: { managerId: String(nextManager._id) },
  });

  assert.equal(response.status, 409);
  assert.equal(String(store.managerId), String(previousManager._id));
  assert.equal(String(previousManager.assignedStoreId), String(store._id));
  assert.equal(nextManager.assignedStoreId, null);
  assert.equal(mocks.calls.storeFindOneAndUpdate.length, 0);
  assert.equal(mocks.calls.userUpdateOne.length, 1);
});

test("HTTP store reassignment rejects a missing or stale previous manager before writes", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const call = createHttpClient(await startTestServer(t));

  for (const includePreviousManager of [false, true]) {
    const store = makeStore();
    const previousManagerId = store.managerId;
    const previousManager = includePreviousManager
      ? makeUser(USER_ROLES.STORE_MANAGER, {
          _id: previousManagerId,
          assignedStoreId: null,
        })
      : null;
    const nextManager = makeUser(USER_ROLES.STORE_MANAGER);

    const mocks = installStoreAssignmentMocks({
      users: [admin, nextManager, ...(previousManager ? [previousManager] : [])],
      stores: [store],
    });
    const response = await call(`/api/stores/${store._id}`, {
      method: "PATCH",
      token: signAccessToken(admin),
      body: { managerId: String(nextManager._id) },
    });

    assert.equal(response.status, 409);
    assert.equal(String(store.managerId), String(previousManagerId));
    assert.equal(nextManager.assignedStoreId, null);
    assert.equal(mocks.calls.userUpdateOne.length, 0);
    assert.equal(mocks.calls.storeFindOneAndUpdate.length, 0);
  }
});

test("HTTP store reassignment rolls back the new claim when previous-manager cleanup fails", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const call = createHttpClient(await startTestServer(t));

  for (const cleanupFailure of ["not-modified", "throws"]) {
    const store = makeStore();
    const previousManager = makeUser(USER_ROLES.STORE_MANAGER, {
      assignedStoreId: store._id,
    });
    const nextManager = makeUser(USER_ROLES.STORE_MANAGER);
    store.managerId = previousManager._id;

    const mocks = installStoreAssignmentMocks({
      users: [admin, previousManager, nextManager],
      stores: [store],
      options: {
        userUpdateOne(filter, update, index, applyUserUpdate) {
          if (index === 1) {
            if (cleanupFailure === "throws") {
              throw new Error("previous-manager cleanup unavailable");
            }
            return { matchedCount: 0, modifiedCount: 0 };
          }
          return applyUserUpdate(filter, update);
        },
      },
    });

    const response = await call(`/api/stores/${store._id}`, {
      method: "PATCH",
      token: signAccessToken(admin),
      body: { managerId: String(nextManager._id) },
    });

    assert.equal(response.status, cleanupFailure === "throws" ? 500 : 409);
    assert.equal(String(store.managerId), String(previousManager._id));
    assert.equal(String(previousManager.assignedStoreId), String(store._id));
    assert.equal(nextManager.assignedStoreId, null);
    assert.equal(mocks.calls.storeFindOneAndUpdate.length, 0);
    assert.equal(mocks.calls.userUpdateOne.length, 3);
    if (cleanupFailure === "throws") {
      assert.deepEqual(await response.json(), {
        success: false,
        message: "Unable to complete the store request.",
      });
    }
  }
});

test("HTTP store reassignment compensates manager references after Store write failure", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore();
  const previousManager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: store._id,
  });
  const nextManager = makeUser(USER_ROLES.STORE_MANAGER);
  store.managerId = previousManager._id;

  const mocks = installStoreAssignmentMocks({
    users: [admin, previousManager, nextManager],
    stores: [store],
    options: {
      storeFindOneAndUpdateError: new Error("store write failure"),
    },
  });

  const call = createHttpClient(await startTestServer(t));
  const response = await call(`/api/stores/${store._id}`, {
    method: "PATCH",
    token: signAccessToken(admin),
    body: { managerId: String(nextManager._id) },
  });

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    success: false,
    message: "Unable to complete the store request.",
  });
  assert.equal(String(store.managerId), String(previousManager._id));
  assert.equal(String(previousManager.assignedStoreId), String(store._id));
  assert.equal(nextManager.assignedStoreId, null);
  assert.equal(mocks.calls.userUpdateOne.length, 4);
  assert.deepEqual(mocks.calls.userUpdateOne[2].update, {
    $set: { assignedStoreId: String(store._id) },
  });
  assert.deepEqual(mocks.calls.userUpdateOne[3].update, {
    $set: { assignedStoreId: null },
  });
});

test("HTTP store reassignment reports rollback failures without claiming success", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore();
  const previousManager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: store._id,
  });
  const nextManager = makeUser(USER_ROLES.STORE_MANAGER);
  store.managerId = previousManager._id;

  const mocks = installStoreAssignmentMocks({
    users: [admin, previousManager, nextManager],
    stores: [store],
    options: {
      storeFindOneAndUpdateError: new Error("store write failure"),
      userUpdateOne(filter, update, index, applyUserUpdate) {
        if (index === 2) {
          return { matchedCount: 0, modifiedCount: 0 };
        }
        return applyUserUpdate(filter, update);
      },
    },
  });

  const call = createHttpClient(await startTestServer(t));
  const response = await call(`/api/stores/${store._id}`, {
    method: "PATCH",
    token: signAccessToken(admin),
    body: { managerId: String(nextManager._id) },
  });
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.match(body.message, /rollback could not be verified/i);
  assert.equal(String(store.managerId), String(previousManager._id));
  assert.equal(previousManager.assignedStoreId, null);
  assert.equal(nextManager.assignedStoreId, null);
  assert.equal(mocks.calls.userUpdateOne.length, 4);
});

test("concurrent reassignment attempts cannot both claim the same previous manager", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const store = makeStore();
  const previousManager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: store._id,
  });
  const firstNextManager = makeUser(USER_ROLES.STORE_MANAGER);
  const secondNextManager = makeUser(USER_ROLES.STORE_MANAGER);
  store.managerId = previousManager._id;

  let arrivals = 0;
  let releaseReads;
  const storeReadBarrier = new Promise((resolve) => {
    releaseReads = resolve;
  });
  const mocks = installStoreAssignmentMocks({
    users: [admin, previousManager, firstNextManager, secondNextManager],
    stores: [store],
    options: {
      async beforeStoreFindById() {
        arrivals += 1;
        if (arrivals === 2) releaseReads();
        if (arrivals <= 2) await storeReadBarrier;
      },
    },
  });

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const responses = await Promise.all([
    call(`/api/stores/${store._id}`, {
      method: "PATCH",
      token,
      body: { managerId: String(firstNextManager._id) },
    }),
    call(`/api/stores/${store._id}`, {
      method: "PATCH",
      token,
      body: { managerId: String(secondNextManager._id) },
    }),
  ]);
  const statuses = responses.map((response) => response.status).sort();

  assert.deepEqual(statuses, [200, 409]);
  const assignedManager = [firstNextManager, secondNextManager].find(
    (manager) => String(manager.assignedStoreId) === String(store._id)
  );
  const unassignedManager = [firstNextManager, secondNextManager].find(
    (manager) => manager !== assignedManager
  );
  assert.ok(assignedManager);
  assert.equal(String(store.managerId), String(assignedManager._id));
  assert.equal(previousManager.assignedStoreId, null);
  assert.equal(unassignedManager.assignedStoreId, null);
  assert.equal(mocks.calls.storeFindOneAndUpdate.length, 1);
});

test("HTTP admin store assignment rejects invalid Store or Manager IDs before assignment writes", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const manager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: null,
  });
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  // Invalid store id in the path.
  const badStorePath = installStoreAssignmentMocks({
    users: [admin, manager],
    stores: [],
  });
  const badStoreResponse = await call("/api/stores/not-an-object-id", {
    method: "PATCH",
    token,
    body: { managerId: String(manager._id) },
  });
  assert.equal(badStoreResponse.status, 400);
  assert.equal(badStorePath.calls.storeFindById.length, 0);
  assert.deepEqual(badStorePath.calls.userFindById, [String(admin._id)]);
  assert.equal(badStorePath.calls.storeSave.length, 0);
  assert.equal(badStorePath.calls.userUpdateOne.length, 0);

  // Invalid manager id in the body of a store update.
  for (const badManagerId of [
    "not-an-object-id",
    { $ne: null },
    "",
    123,
  ]) {
    const store = makeStore();
    const previousManagerId = String(store.managerId);
    const mocks = installStoreAssignmentMocks({
      users: [admin, manager],
      stores: [store],
    });
    const response = await call(`/api/stores/${store._id}`, {
      method: "PATCH",
      token,
      body: { managerId: badManagerId },
    });
    assert.equal(
      response.status,
      400,
      `expected 400 for managerId: ${JSON.stringify(badManagerId)}`
    );
    assert.equal(mocks.calls.storeFindById.length, 1);
    assert.deepEqual(mocks.calls.userFindById, [String(admin._id)]);
    assert.equal(mocks.calls.storeSave.length, 0);
    assert.equal(mocks.calls.userUpdateOne.length, 0);
    assert.equal(String(store.managerId), previousManagerId);
  }

  // Missing or malformed manager id when creating a store.
  for (const body of [
    validStoreBody(),
    { ...validStoreBody(), managerId: "not-an-object-id" },
    { ...validStoreBody(), managerId: { $ne: null } },
  ]) {
    const mocks = installStoreAssignmentMocks({
      users: [admin, manager],
      stores: [],
    });
    const response = await call("/api/stores", {
      method: "POST",
      token,
      body,
    });
    assert.equal(response.status, 400);
    assert.equal(mocks.calls.storeFindOne.length, 0);
    assert.deepEqual(mocks.calls.userFindById, [String(admin._id)]);
    assert.equal(mocks.calls.storeSave.length, 0);
    assert.equal(mocks.calls.userUpdateOne.length, 0);
  }
});

test("HTTP admin store assignment rejects customer, admin, inactive, missing, and already-assigned managers", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const otherAdmin = makeUser(USER_ROLES.ADMIN, { name: "Target Admin" });
  const customer = makeUser(USER_ROLES.CUSTOMER, { name: "Target Customer" });
  const inactiveManager = makeUser(USER_ROLES.STORE_MANAGER, {
    isActive: false,
    assignedStoreId: null,
  });
  const alreadyAssignedManager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: oid(),
  });

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  const cases = [
    { label: "customer", target: customer, expectedStatus: 400 },
    { label: "admin", target: otherAdmin, expectedStatus: 400 },
    { label: "inactive manager", target: inactiveManager, expectedStatus: 400 },
    { label: "missing manager", target: null, expectedStatus: 400 },
    {
      label: "already-assigned manager",
      target: alreadyAssignedManager,
      expectedStatus: 409,
    },
  ];

  for (const { label, target, expectedStatus } of cases) {
    const store = makeStore();
    const previousManagerId = String(store.managerId);
    const targetId = target ? String(target._id) : String(oid());
    const mocks = installStoreAssignmentMocks({
      users: [admin, ...(target ? [target] : [])],
      stores: [store],
    });

    const response = await call(`/api/stores/${store._id}`, {
      method: "PATCH",
      token,
      body: { managerId: targetId },
    });

    assert.equal(
      response.status,
      expectedStatus,
      `unexpected status for ${label}`
    );
    const body = await response.json();
    assert.equal(body.success, false, `expected failure for ${label}`);
    assert.equal(mocks.calls.storeSave.length, 0, `${label} must not save`);
    assert.equal(
      mocks.calls.userUpdateOne.length,
      0,
      `${label} must not update users`
    );
    assert.equal(String(store.managerId), previousManagerId);
  }

  // Store creation must also reject non-manager accounts.
  for (const target of [customer, otherAdmin]) {
    const mocks = installStoreAssignmentMocks({
      users: [admin, target],
      stores: [],
    });
    const response = await call("/api/stores", {
      method: "POST",
      token,
      body: { ...validStoreBody(), managerId: String(target._id) },
    });
    assert.equal(response.status, 400);
    assert.equal(mocks.calls.storeSave.length, 0);
    assert.equal(mocks.calls.userUpdateOne.length, 0);
  }
});

test("HTTP admin store assignment preserves rollback behavior when the manager claim or store save fails", async (t) => {
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalConsoleError;
  });

  const admin = makeUser(USER_ROLES.ADMIN);
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  // Store creation rolls back the new store if claiming the manager fails.
  const creationManager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: null,
  });
  const creationMocks = installStoreAssignmentMocks({
    users: [admin, creationManager],
    stores: [],
    options: {
      userUpdateOne: () => ({ matchedCount: 0, modifiedCount: 0 }),
    },
  });

  const failedCreate = await call("/api/stores", {
    method: "POST",
    token,
    body: {
      ...validStoreBody(),
      managerId: String(creationManager._id),
    },
  });

  assert.equal(failedCreate.status, 409);
  const failedCreateBody = await failedCreate.json();
  assert.deepEqual(failedCreateBody, {
    success: false,
    message: "This store manager is already assigned to another store.",
  });
  assert.equal(creationMocks.calls.storeSave.length, 1);
  assert.equal(creationMocks.calls.storeDeleteOne.length, 1);
  assert.deepEqual(creationMocks.calls.storeDeleteOne[0], {
    _id: creationMocks.calls.storeSave[0]._id,
  });
  assert.equal(creationMocks.calls.userUpdateOne.length, 1);

  // Reassignment restores both manager assignments if the Store write fails.
  const freeManager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: null,
  });
  const store = makeStore();
  const previousManager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: store._id,
  });
  store.managerId = previousManager._id;
  const reassignmentMocks = installStoreAssignmentMocks({
    users: [admin, previousManager, freeManager],
    stores: [store],
    options: {
      storeFindOneAndUpdateError: new Error(
        "write failure: internal database detail"
      ),
    },
  });

  const failedReassign = await call(`/api/stores/${store._id}`, {
    method: "PATCH",
    token,
    body: { managerId: String(freeManager._id) },
  });

  assert.equal(failedReassign.status, 500);
  const failedReassignBody = await failedReassign.json();
  assert.deepEqual(failedReassignBody, {
    success: false,
    message: "Unable to complete the store request.",
  });
  assert.equal(reassignmentMocks.calls.storeSave.length, 0);
  assert.equal(reassignmentMocks.calls.userUpdateOne.length, 4);
  assert.deepEqual(reassignmentMocks.calls.userUpdateOne[0], {
    filter: {
      _id: String(freeManager._id),
      role: "store_manager",
      isActive: true,
      assignedStoreId: null,
    },
    update: { $set: { assignedStoreId: store._id } },
  });
  assert.deepEqual(reassignmentMocks.calls.userUpdateOne[1], {
    filter: {
      _id: String(previousManager._id),
      role: "store_manager",
      assignedStoreId: store._id,
    },
    update: { $set: { assignedStoreId: null } },
  });
  assert.equal(String(previousManager.assignedStoreId), String(store._id));
  assert.equal(freeManager.assignedStoreId, null);
  assert.equal(String(store.managerId), String(previousManager._id));
  const reassignText = JSON.stringify(failedReassignBody);
  assert.ok(!reassignText.includes("write failure"));
  assert.ok(!reassignText.includes("internal database detail"));
});

// ---------------------------------------------------------------------------
// Public registration regression
// ---------------------------------------------------------------------------

test("HTTP public registration remains customer-only and cannot create managers or admins", async (t) => {
  installManagerMocks({ users: [] });
  const savedUsers = [];

  User.prototype.setPassword = async function () {
    this.passwordHash = "hashed-test-password";
    return this;
  };
  User.prototype.save = async function () {
    savedUsers.push(this);
    return this;
  };

  const call = createHttpClient(await startTestServer(t));
  const baseBody = {
    name: "Public Customer",
    email: "Public.Customer@Example.com",
    password: "Password1",
  };

  for (const role of ["store_manager", "admin"]) {
    const response = await call("/api/auth/register", {
      method: "POST",
      body: { ...baseBody, role },
    });
    assert.equal(response.status, 403, `public registration role: ${role}`);
    assert.equal((await response.json()).success, false);
  }

  const unknownRole = await call("/api/auth/register", {
    method: "POST",
    body: { ...baseBody, role: "manager" },
  });
  assert.equal(unknownRole.status, 400);

  assert.equal(savedUsers.length, 0);

  const customer = await call("/api/auth/register", {
    method: "POST",
    body: baseBody,
  });
  assert.equal(customer.status, 201);
  const customerBody = await customer.json();
  assert.equal(customerBody.success, true);
  assert.equal(customerBody.data.user.role, "customer");
  assert.equal(savedUsers.length, 1);
  assert.equal(savedUsers[0].role, "customer");
  assert.equal(savedUsers[0].email, "public.customer@example.com");
  assert.equal(savedUsers[0].passwordHash, "hashed-test-password");
  assert.equal(customer.headers.get("set-cookie"), null);
  assertNoForbiddenKeys(customerBody);
});

test("HTTP admin manager endpoints return safe 500 responses for unexpected database errors", async (t) => {
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = originalConsoleError;
  });

  const admin = makeUser(USER_ROLES.ADMIN);
  const manager = makeUser(USER_ROLES.STORE_MANAGER, {
    assignedStoreId: null,
  });
  const secretErrorText =
    "MongoServerError: connect failed mongodb://dbadmin:supersecret@db.internal/greenbasket";
  const leakedTerms = [
    "MongoServerError",
    "mongodb://",
    "supersecret",
    "db.internal",
    "stack",
  ];
  const expectedBody = {
    success: false,
    message: "Unable to complete the store manager request.",
  };

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  function assertSafe500(body, label) {
    assert.deepEqual(body, expectedBody, label);
    const text = JSON.stringify(body);
    for (const term of leakedTerms) {
      assert.ok(
        !text.includes(term),
        `${label} leaked "${term}" in response`
      );
    }
  }

  // List count failure.
  installManagerMocks({
    users: [admin, manager],
    options: {
      beforeUserCountDocuments() {
        throw new Error(secretErrorText);
      },
    },
  });
  let response = await call("/api/admin/managers", { token });
  assert.equal(response.status, 500);
  assertSafe500(await response.json(), "list failure");

  // Detail lookup failure.
  installManagerMocks({
    users: [admin, manager],
    options: { userFindOneError: new Error(secretErrorText) },
  });
  response = await call(`/api/admin/managers/${manager._id}`, { token });
  assert.equal(response.status, 500);
  assertSafe500(await response.json(), "detail failure");

  const writeCalls = installWriteSpies();
  User.prototype.setPassword = async function () {
    this.passwordHash = "hashed-test-password";
    return this;
  };
  User.prototype.save = async function () {
    throw new Error(secretErrorText);
  };

  // Creation persistence failure.
  installManagerMocks({ users: [admin] });
  response = await call("/api/admin/managers", {
    method: "POST",
    token,
    body: {
      name: "Error Manager",
      email: "error.manager@example.com",
      password: "Password1",
    },
  });
  assert.equal(response.status, 500);
  assertSafe500(await response.json(), "creation failure");

  // Status persistence failure.
  installManagerMocks({ users: [admin, manager] });
  response = await call(
    `/api/admin/managers/${manager._id}/status`,
    {
      method: "PATCH",
      token,
      body: { isActive: false },
    }
  );
  assert.equal(response.status, 500);
  assertSafe500(await response.json(), "status failure");
  assert.equal(writeCalls.length, 0);
});
