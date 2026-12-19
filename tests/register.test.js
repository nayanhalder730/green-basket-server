import test from "node:test";
import assert from "node:assert/strict";

import User from "../src/models/User.js";
import { login, register } from "../src/controllers/authController.js";
import ApiError from "../src/utils/ApiError.js";

// Dummy values used only to exercise token cookie issuance in tests.
process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_REFRESH_SECRET = "unit-test-refresh-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";
process.env.JWT_REFRESH_EXPIRES_IN = "7d";

const originalFindOne = User.findOne;
const originalSetPassword = User.prototype.setPassword;
const originalSave = User.prototype.save;

let createdUser;

function makeRes() {
  return {
    statusCode: 0,
    body: null,
    cookies: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    cookie(name, value, options) {
      this.cookies.push({ name, value, options });
    },
  };
}

test.beforeEach(() => {
  createdUser = null;
  User.findOne = async () => null;
  User.prototype.setPassword = async function () {
    this.passwordHash = "hashed-test-password";
    return this;
  };
  User.prototype.save = async function () {
    createdUser = this;
    return this;
  };
});

test.afterEach(() => {
  User.findOne = originalFindOne;
  User.prototype.setPassword = originalSetPassword;
  User.prototype.save = originalSave;
});

const validBody = {
  name: "Jane Doe",
  email: "Jane@Example.com",
  password: "Password1",
};

test("normal public registration creates a customer account", async () => {
  const res = makeRes();
  let nextError;

  await register({ body: { ...validBody } }, res, (error) => {
    nextError = error;
  });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 201);
  assert.equal(createdUser.role, "customer");
  assert.equal(res.body.data.user.role, "customer");
  assert.equal(createdUser.email, "jane@example.com");
  assert.equal(createdUser.authProvider, "local");
  assert.equal(createdUser.passwordHash, "hashed-test-password");
});

test("registration with role store_manager cannot create a store manager", async () => {
  const res = makeRes();
  let nextError;

  await register(
    { body: { ...validBody, role: "store_manager" } },
    res,
    (error) => {
      nextError = error;
    }
  );

  assert.ok(nextError instanceof ApiError);
  assert.equal(nextError.statusCode, 403);
  assert.equal(createdUser, null);
  assert.equal(res.statusCode, 0);
});

test("registration with role admin cannot create an admin", async () => {
  const res = makeRes();
  let nextError;

  await register({ body: { ...validBody, role: "admin" } }, res, (error) => {
    nextError = error;
  });

  assert.ok(nextError instanceof ApiError);
  assert.equal(nextError.statusCode, 403);
  assert.equal(createdUser, null);
});

test("registration with an unknown role is rejected", async () => {
  const res = makeRes();
  let nextError;

  await register({ body: { ...validBody, role: "manager" } }, res, (error) => {
    nextError = error;
  });

  assert.ok(nextError instanceof ApiError);
  assert.equal(nextError.statusCode, 400);
  assert.equal(createdUser, null);
});

test("existing email/password login still issues JWT cookies", async () => {
  const existingUser = {
    _id: "user-1",
    name: "Jane Doe",
    email: "jane@example.com",
    role: "customer",
    authProvider: "local",
    isActive: true,
    refreshTokens: [],
    comparePassword: async () => true,
    save: async function () {
      return this;
    },
    toPublicJSON: () => ({
      id: "user-1",
      name: "Jane Doe",
      email: "jane@example.com",
      role: "customer",
    }),
  };

  User.findOne = () => ({ select: async () => existingUser });

  const res = makeRes();
  let nextError;

  await login(
    { body: { email: "jane@example.com", password: "Password1" } },
    res,
    (error) => {
      nextError = error;
    }
  );

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.user.role, "customer");
  assert.deepEqual(
    res.cookies.map((cookie) => cookie.name).sort(),
    ["gb_access_token", "gb_refresh_token"]
  );
});
