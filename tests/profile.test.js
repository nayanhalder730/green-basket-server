import test from "node:test";
import assert from "node:assert/strict";

import app from "../src/app.js";
import { updateMyProfile } from "../src/controllers/authController.js";
import User from "../src/models/User.js";
import { signAccessToken } from "../src/lib/jwt.js";
import { ACCESS_TOKEN_COOKIE } from "../src/utils/constants.js";

process.env.JWT_ACCESS_SECRET = "unit-test-profile-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const originalFindById = User.findById;
const originalSave = User.prototype.save;

let currentUser;
let lookedUpIds;
let selectedFields;
let saveCount;

function makeUser(role = "customer") {
  const user = new User({
    name: "Original Person",
    email: `${role}@example.test`,
    authProvider: "local",
    role,
    isActive: true,
    avatarUrl: null,
    phone: null,
  });
  user.passwordHash = "password-hash-test-sentinel";
  user.passwordResetTokenHash = "reset-hash-test-sentinel";
  user.passwordResetExpiresAt = new Date("2030-01-01T00:00:00.000Z");
  user.refreshTokens = [{ tokenHash: "refresh-hash-test-sentinel", expiresAt: new Date("2030-01-01T00:00:00.000Z") }];
  return user;
}

function authenticatedCookie(user) {
  return `${ACCESS_TOKEN_COOKIE}=${signAccessToken(user)}`;
}

async function startTestServer(t) {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function patchProfile(baseUrl, user, payload, { authenticated = true } = {}) {
  return fetch(`${baseUrl}/api/auth/me`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(authenticated ? { Cookie: authenticatedCookie(user) } : {}),
    },
    body: JSON.stringify(payload),
  });
}

test.beforeEach(() => {
  currentUser = makeUser("customer");
  lookedUpIds = [];
  selectedFields = [];
  saveCount = 0;
  User.findById = (id) => {
    lookedUpIds.push(String(id));
    return {
      select: (fields) => {
        selectedFields.push(fields);
        return Promise.resolve(currentUser);
      },
      then(resolve, reject) {
        return Promise.resolve(currentUser).then(resolve, reject);
      },
    };
  };
  User.prototype.save = async function () {
    saveCount += 1;
    return this;
  };
});

async function invokeProfileUpdate(payload, user = currentUser) {
  const result = { status: null, body: null };
  let forwardedError;
  const res = {
    status(status) {
      result.status = status;
      return this;
    },
    json(body) {
      result.body = body;
      return this;
    },
  };

  await updateMyProfile(
    { user: user?.toPublicJSON?.() ?? null, body: payload },
    res,
    (error) => {
      forwardedError = error;
    }
  );
  return { result, error: forwardedError };
}

test("profile save selects the hidden password hash for model validation only", async () => {
  const { result, error } = await invokeProfileUpdate({ name: "Updated Name" });
  assert.equal(error, undefined);
  assert.equal(result.status, 200);
  assert.ok(selectedFields.includes("+passwordHash"));
  assert.equal("passwordHash" in result.body.data.user, false);
});

test("profile validation errors return 400", async () => {
  User.prototype.save = async function () {
    const error = new Error("private validation detail");
    error.name = "ValidationError";
    throw error;
  };

  const { error } = await invokeProfileUpdate({ name: "Updated Name" });
  assert.equal(error.statusCode, 400);
  assert.equal(error.message, "Profile details are invalid.");
});

test("profile unique conflicts return 409 without database details", async () => {
  User.prototype.save = async function () {
    const error = new Error("private duplicate index detail");
    error.code = 11000;
    throw error;
  };

  const { error } = await invokeProfileUpdate({ name: "Updated Name" });
  assert.equal(error.statusCode, 409);
  assert.equal(
    error.message,
    "Profile details conflict with an existing account."
  );
});

test("unexpected profile database errors are forwarded to the global handler", async () => {
  const failure = new Error("database unavailable");
  User.prototype.save = async function () {
    throw failure;
  };

  const { error } = await invokeProfileUpdate({ name: "Updated Name" });
  assert.equal(error, failure);
});

test("profile update returns 401 and 404 for missing identity and user", async () => {
  const missingIdentity = await invokeProfileUpdate({ name: "Updated Name" }, null);
  assert.equal(missingIdentity.error.statusCode, 401);

  const authenticatedUser = makeUser("customer");
  currentUser = null;
  const missingUser = await invokeProfileUpdate(
    { name: "Updated Name" },
    authenticatedUser
  );
  assert.equal(missingUser.error.statusCode, 404);
});

test.afterEach(() => {
  User.findById = originalFindById;
  User.prototype.save = originalSave;
});

test("customer can update their own name, photo URL, and phone", async (t) => {
  const baseUrl = await startTestServer(t);
  const response = await patchProfile(baseUrl, currentUser, {
    name: "  New Customer  ",
    avatarUrl: "https://images.example.test/customer.png",
    phone: "+880 1712-345678",
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.user.name, "New Customer");
  assert.equal(body.data.user.avatarUrl, "https://images.example.test/customer.png");
  assert.equal(body.data.user.phone, "+880 1712-345678");
  assert.equal(body.data.user.email, "customer@example.test");
  assert.equal(saveCount, 1);
  assert.deepEqual(lookedUpIds, [String(currentUser._id), String(currentUser._id)]);
});

test("admin can update only their own profile fields", async (t) => {
  currentUser = makeUser("admin");
  const baseUrl = await startTestServer(t);
  const response = await patchProfile(baseUrl, currentUser, { name: "Admin Name" });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.user.name, "Admin Name");
  assert.equal(body.data.user.role, "admin");
  assert.equal(saveCount, 1);
});

test("unauthenticated profile update is rejected", async (t) => {
  const baseUrl = await startTestServer(t);
  const response = await patchProfile(baseUrl, currentUser, { name: "New Name" }, { authenticated: false });
  assert.equal(response.status, 401);
  assert.equal(saveCount, 0);
});

test("customer, manager, and admin profile updates never use a client-supplied user ID", async (t) => {
  const baseUrl = await startTestServer(t);
  const authenticatedIds = [];
  for (const role of ["customer", "store_manager", "admin"]) {
    currentUser = makeUser(role);
    authenticatedIds.push(String(currentUser._id));
    const response = await patchProfile(baseUrl, currentUser, {
      name: "New Name",
      userId: "507f1f77bcf86cd799439011",
    });
    assert.equal(response.status, 400);
  }
  assert.deepEqual(lookedUpIds, authenticatedIds);
  assert.equal(saveCount, 0);
});

test("role, account, assignment, email, password, and token fields are rejected", async (t) => {
  const baseUrl = await startTestServer(t);
  const forbiddenFields = [
    "role",
    "isActive",
    "assignedStoreId",
    "storeId",
    "managerId",
    "email",
    "passwordHash",
    "refreshTokens",
    "passwordResetTokenHash",
    "passwordResetExpiresAt",
  ];

  for (const field of forbiddenFields) {
    const response = await patchProfile(baseUrl, currentUser, { [field]: "attacker-value" });
    assert.equal(response.status, 400, `${field} should be rejected`);
  }
  assert.equal(saveCount, 0);
});

test("profile values are validated and invalid updates do not save", async (t) => {
  const baseUrl = await startTestServer(t);
  const invalidUpdates = [
    { name: "A" },
    { name: "x".repeat(81) },
    { name: 123 },
    { avatarUrl: "javascript:alert(1)" },
    { avatarUrl: "https://user:pass@example.test/avatar.png" },
    { phone: "not-a-phone" },
    { phone: "+123456789012345678901" },
    {},
  ];

  for (const payload of invalidUpdates) {
    const response = await patchProfile(baseUrl, currentUser, payload);
    assert.equal(response.status, 400, `${JSON.stringify(payload)} should be rejected`);
  }
  assert.equal(saveCount, 0);
});

test("profile update response excludes authentication and reset secrets", async (t) => {
  const baseUrl = await startTestServer(t);
  const response = await patchProfile(baseUrl, currentUser, { name: "Safe Name" });
  const serialized = await response.text();

  assert.equal(response.status, 200);
  for (const field of [
    "passwordHash",
    "refreshTokens",
    "passwordResetTokenHash",
    "passwordResetExpiresAt",
    "googleId",
    "password-hash-test-sentinel",
    "reset-hash-test-sentinel",
    "refresh-hash-test-sentinel",
  ]) {
    assert.equal(serialized.includes(field), false, `${field} must not be returned`);
  }
});

test("store managers can update only their own validated personal profile", async (t) => {
  currentUser = makeUser("store_manager");
  const baseUrl = await startTestServer(t);
  const response = await patchProfile(baseUrl, currentUser, {
    name: "Updated Manager",
    avatarUrl: "https://images.example.test/manager.png",
    phone: "+880 1712-345678",
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.data.user.name, "Updated Manager");
  assert.equal(body.data.user.avatarUrl, "https://images.example.test/manager.png");
  assert.equal(body.data.user.phone, "+880 1712-345678");
  assert.equal(body.data.user.role, "store_manager");
  assert.equal(saveCount, 1);
});
