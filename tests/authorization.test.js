import test from "node:test";
import assert from "node:assert/strict";

import User from "../src/models/User.js";
import { authenticate } from "../src/middleware/authMiddleware.js";
import {
  authorizeRoles,
  canAccessStore,
  requireStoreAccess,
} from "../src/middleware/roleMiddleware.js";
import { signAccessToken } from "../src/lib/jwt.js";
import { ACCESS_TOKEN_COOKIE } from "../src/utils/constants.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const originalFindById = User.findById;

function makeRes() {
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
  };
}

async function run(middleware, req) {
  const res = makeRes();
  let nextCalled = false;
  let nextError;
  await middleware(req, res, (error) => {
    nextCalled = true;
    nextError = error;
  });
  return { res, nextCalled, nextError };
}

function makeUser(overrides = {}) {
  const user = {
    _id: "user-1",
    role: "customer",
    isActive: true,
    assignedStoreId: null,
    toPublicJSON: () => ({
      id: "user-1",
      role: user.role,
      isActive: user.isActive,
      assignedStoreId: user.assignedStoreId,
    }),
    ...overrides,
  };
  return user;
}

function requestWithToken(user) {
  return {
    cookies: { [ACCESS_TOKEN_COOKIE]: signAccessToken(user) },
    headers: {},
  };
}

test.afterEach(() => {
  User.findById = originalFindById;
});

test("authentication rejects a missing or invalid access token", async () => {
  const missing = await run(authenticate, { cookies: {}, headers: {} });
  assert.equal(missing.res.statusCode, 401);
  assert.equal(missing.nextCalled, false);

  const invalid = await run(authenticate, {
    cookies: { [ACCESS_TOKEN_COOKIE]: "not-a-jwt" },
    headers: {},
  });
  assert.equal(invalid.res.statusCode, 401);
  assert.equal(invalid.nextCalled, false);
});

test("authentication attaches a sanitized user from a valid cookie", async () => {
  User.findById = async () => makeUser();
  const req = requestWithToken(makeUser());

  const result = await run(authenticate, req);

  assert.equal(result.nextCalled, true);
  assert.equal(result.nextError, undefined);
  assert.equal(req.user.role, "customer");
  assert.equal(req.user.id, "user-1");
});

test("authentication rejects missing and inactive users", async () => {
  User.findById = async () => null;
  const missing = await run(authenticate, requestWithToken(makeUser()));
  assert.equal(missing.res.statusCode, 401);

  User.findById = async () => makeUser({ isActive: false });
  const inactive = await run(authenticate, requestWithToken(makeUser()));
  assert.equal(inactive.res.statusCode, 403);
});

test("role authorization blocks wrong roles and missing users", async () => {
  const anonymous = await run(authorizeRoles("customer"), {});
  assert.equal(anonymous.res.statusCode, 401);

  const wrongRole = await run(authorizeRoles("admin"), {
    user: { role: "customer" },
  });
  assert.equal(wrongRole.res.statusCode, 403);

  const allowed = await run(authorizeRoles("customer", "admin"), {
    user: { role: "customer" },
  });
  assert.equal(allowed.nextCalled, true);
});

test("store access is limited to the assigned store (admins exempt)", () => {
  const manager = { role: "store_manager", assignedStoreId: "store-1" };
  assert.ok(canAccessStore(manager, "store-1"));
  assert.ok(!canAccessStore(manager, "store-2"));
  assert.ok(!canAccessStore({ role: "store_manager", assignedStoreId: null }, "store-1"));
  assert.ok(canAccessStore({ role: "admin" }, "store-2"));
  assert.ok(!canAccessStore({ role: "customer" }, "store-1"));
  assert.ok(!canAccessStore(null, "store-1"));
});

test("requireStoreAccess enforces assignment and admin override", async () => {
  const guard = requireStoreAccess("storeId");

  const admin = await run(guard, {
    user: { role: "admin" },
    params: { storeId: "store-other" },
  });
  assert.equal(admin.nextCalled, true);

  const customer = await run(guard, {
    user: { role: "customer" },
    params: { storeId: "store-1" },
  });
  assert.equal(customer.res.statusCode, 403);

  const unassigned = await run(guard, {
    user: { role: "store_manager", assignedStoreId: null },
    params: { storeId: "store-1" },
  });
  assert.equal(unassigned.res.statusCode, 403);

  const wrongStore = await run(guard, {
    user: { role: "store_manager", assignedStoreId: "store-1" },
    params: { storeId: "store-2" },
  });
  assert.equal(wrongStore.res.statusCode, 403);

  const rightStoreReq = {
    user: { role: "store_manager", assignedStoreId: "store-1" },
    params: { storeId: "store-1" },
  };
  const rightStore = await run(guard, rightStoreReq);
  assert.equal(rightStore.nextCalled, true);
  assert.equal(rightStoreReq.storeId, "store-1");
});
