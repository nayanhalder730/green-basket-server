import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";

import User from "../src/models/User.js";
import {
  forgotPassword,
  resetPassword,
} from "../src/controllers/authController.js";
import { authenticate } from "../src/middleware/authMiddleware.js";
import { createRateLimiter } from "../src/middleware/rateLimitMiddleware.js";
import { signAccessToken, verifyAccessToken } from "../src/lib/jwt.js";
import {
  generateResetToken,
  hashResetToken,
} from "../src/services/passwordResetService.js";
import {
  isEmailConfigured,
  sendPasswordResetEmail,
} from "../src/services/resendEmailService.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_REFRESH_SECRET = "unit-test-refresh-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";
process.env.JWT_REFRESH_EXPIRES_IN = "7d";

const originalFetch = globalThis.fetch;

const originalFindOne = User.findOne;
const originalFindOneAndUpdate = User.findOneAndUpdate;
const originalUpdateOne = User.updateOne;
const originalFindById = User.findById;

let fetchMock;
let consoleErrorCalls;

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    cookies: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    cookie() {
      this.cookies.push(Array.from(arguments));
      return this;
    },
  };
}

function restoreEnvKeys(keys) {
  for (const key of keys) {
    const previous = process.env[key];
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
}

test.beforeEach(async () => {
  fetchMock = undefined;
  consoleErrorCalls = [];
  process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
  process.env.JWT_REFRESH_SECRET = "unit-test-refresh-secret";
  process.env.JWT_ACCESS_EXPIRES_IN = "15m";
  process.env.JWT_REFRESH_EXPIRES_IN = "7d";

  globalThis.fetch = fetchMock
    ? fetchMock
    : async () =>
        new Response(JSON.stringify({ id: "resend-mock-message-id" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });

  User.findOne = originalFindOne;
  User.findOneAndUpdate = originalFindOneAndUpdate;
  User.updateOne = originalUpdateOne;
  User.findById = originalFindById;
});

test.afterEach(() => {
  restoreEnvKeys([
    "RESEND_API_KEY",
    "EMAIL_FROM_ADDRESS",
    "EMAIL_FROM_NAME",
    "JWT_ACCESS_SECRET",
    "JWT_REFRESH_SECRET",
    "JWT_ACCESS_EXPIRES_IN",
    "JWT_REFRESH_EXPIRES_IN",
  ]);
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

const originalConsoleError = console.error;

function stubConsoleError() {
  consoleErrorCalls = [];
  console.error = (...args) => {
    consoleErrorCalls.push(args);
  };
}

const eligibleUser = {
  _id: "user-eligible",
  email: "user@example.com",
  isActive: true,
  authProvider: "local",
  passwordHash: "existing-hash",
  toPublicJSON() {
    return { id: this._id, email: this.email, role: "customer" };
  },
};

const googleOnlyUser = {
  _id: "user-google",
  email: "google@example.com",
  isActive: true,
  authProvider: "google",
  passwordHash: null,
};

const inactiveUser = {
  _id: "user-inactive",
  email: "inactive@example.com",
  isActive: false,
  authProvider: "local",
  passwordHash: "existing-hash",
};

async function configureResend() {
  process.env.RESEND_API_KEY = "re_test_unit_key";
  process.env.EMAIL_FROM_ADDRESS = "no-reply@example.com";
  process.env.EMAIL_FROM_NAME = "GreenBasket";
  assert.equal(isEmailConfigured(), true);
}

async function unconfigureResend() {
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_FROM_ADDRESS;
  delete process.env.EMAIL_FROM_NAME;
  assert.equal(isEmailConfigured(), false);
}

test("forgot-password returns 503 and does not look up accounts when Resend is unconfigured", async () => {
  await unconfigureResend();
  let findOneCalled = false;
  User.findOne = async () => {
    findOneCalled = true;
    return eligibleUser;
  };

  const res = makeRes();
  await forgotPassword({ body: { email: "user@example.com" } }, res, () => {});

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.success, false);
  assert.equal(findOneCalled, false);
  assert.equal(res.cookies.length, 0);
  assert.ok(!JSON.stringify(res.body).includes("resetUrl"));
});

test("forgot-password returns generic 200 for an unknown email", async () => {
  await configureResend();
  User.findOne = async () => null;

  const res = makeRes();
  await forgotPassword({ body: { email: "unknown@example.com" } }, res, () => {});

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, "If an account exists for this email, a password reset link has been sent.");
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.cookies.length, 0);
  assert.ok(!JSON.stringify(res.body).includes("resetUrl"));
});

test("forgot-password returns generic 200 for a Google-only account", async () => {
  await configureResend();
  User.findOne = async () => null; // google-only accounts are excluded by the query

  const res = makeRes();
  await forgotPassword({ body: { email: "google@example.com" } }, res, () => {});

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
});

test("forgot-password returns generic 200 for an inactive account", async () => {
  await configureResend();
  User.findOne = async () => null; // inactive accounts are excluded by the query

  const res = makeRes();
  await forgotPassword({ body: { email: "inactive@example.com" } }, res, () => {});

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
});

test("forgot-password rejects an invalid email format", async () => {
  await configureResend();
  User.findOne = async () => null;

  const res = makeRes();
  await forgotPassword({ body: { email: "not-an-email" } }, res, () => {});

  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
  assert.equal(res.body.message, "Please provide a valid email address.");
});

test("forgot-password stores only the reset-token hash and expiry for an eligible account", async () => {
  await configureResend();
  let capturedFilter;
  let capturedUpdate;
  User.findOne = async () => eligibleUser;
  User.findOneAndUpdate = async (filter, update) => {
    capturedFilter = filter;
    capturedUpdate = update;
    return eligibleUser;
  };

  const res = makeRes();
  await forgotPassword({ body: { email: "User@Example.com" } }, res, () => {});

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(capturedFilter.email, "user@example.com");
  assert.equal(capturedFilter.isActive, true);
  assert.equal(capturedFilter.authProvider.$ne, "google");
  assert.ok(capturedUpdate.$set.passwordResetTokenHash);
  assert.ok(capturedUpdate.$set.passwordResetExpiresAt instanceof Date);
  assert.equal(capturedUpdate.$set.passwordResetTokenHash.length, 64);
  assert.equal(res.cookies.length, 0);
  assert.ok(!JSON.stringify(res.body).includes(capturedUpdate.$set.passwordResetTokenHash));
});

test("forgot-password invalidates a previous reset token before storing a new one", async () => {
  await configureResend();
  let storedHash = null;
  let storedExpiry = null;
  User.findOne = async () => eligibleUser;
  User.findOneAndUpdate = async (filter, update) => {
    if (update.$set.passwordResetTokenHash) {
      storedHash = update.$set.passwordResetTokenHash;
      storedExpiry = update.$set.passwordResetExpiresAt;
    } else {
      storedHash = null;
      storedExpiry = null;
    }
    return eligibleUser;
  };

  const res1 = makeRes();
  await forgotPassword({ body: { email: "user@example.com" } }, res1, () => {});
  const firstHash = storedHash;

  const res2 = makeRes();
  await forgotPassword({ body: { email: "user@example.com" } }, res2, () => {});
  assert.notEqual(storedHash, firstHash);
  assert.ok(storedExpiry > new Date(Date.now() - 60_000));
});

test("forgot-password clears the pending token when email delivery fails", async () => {
  await configureResend();
  let clearedHash = null;
  User.findOne = async () => eligibleUser;
  User.findOneAndUpdate = async () => eligibleUser;
  User.updateOne = async (filter, update) => {
    if (update.$set && update.$set.passwordResetTokenHash === null) {
      clearedHash = filter.passwordResetTokenHash;
    }
    return {};
  };
  fetchMock = async () => {
    throw new Error("network down");
  };
  globalThis.fetch = fetchMock;
  stubConsoleError();

  const res = makeRes();
  await forgotPassword({ body: { email: "user@example.com" } }, res, () => {});

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.ok(/^[0-9a-f]{64}$/.test(clearedHash));
  const logText = JSON.stringify(consoleErrorCalls);
  assert.match(logText, /email_send_failed/);
  assert.ok(!logText.includes("@"));
  assert.ok(!logText.includes("reset-password"));
  assert.ok(!logText.includes("token="));
});

test("forgot-password does not leak the reset URL or token in the response", async () => {
  await configureResend();
  let sentToken = null;
  User.findOne = async () => eligibleUser;
  User.findOneAndUpdate = async () => eligibleUser;
  fetchMock = async (url, init) => {
    const body = JSON.parse(init.body);
    sentToken = body.html.match(/href="([^"]+)"/)?.[1] || null;
    return new Response(JSON.stringify({ id: "resend-mock-message-id" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  globalThis.fetch = fetchMock;

  const res = makeRes();
  await forgotPassword({ body: { email: "user@example.com" } }, res, () => {});

  assert.equal(res.statusCode, 200);
  assert.ok(sentToken);
  assert.ok(!JSON.stringify(res.body).includes(sentToken));
  assert.ok(!JSON.stringify(res.body).includes("reset-password"));
});

test("reset-password updates the password, clears the token, and revokes refresh sessions", async () => {
  const { token, tokenHash, expiresAt } = generateResetToken();
  let capturedFilter;
  let capturedUpdate;
  User.findOneAndUpdate = async (filter, update) => {
    capturedFilter = filter;
    capturedUpdate = update;
    return eligibleUser;
  };

  const res = makeRes();
  await resetPassword(
    { body: { token, password: "NewPassword1" } },
    res,
    () => {}
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.message, "Your password has been updated. Please log in again.");
  assert.equal(res.headers["Cache-Control"], "no-store");
  assert.equal(res.cookies.length, 0);
  assert.equal(capturedFilter.passwordResetTokenHash, tokenHash);
  assert.ok(capturedFilter.passwordResetExpiresAt.$gt instanceof Date);
  assert.equal(capturedUpdate.$set.passwordResetTokenHash, null);
  assert.equal(capturedUpdate.$set.passwordResetExpiresAt, null);
  assert.ok(capturedUpdate.$set.passwordChangedAt instanceof Date);
  assert.deepEqual(capturedUpdate.$set.refreshTokens, []);
  assert.deepEqual(capturedUpdate.$set.recentRefreshRotations, []);
  const newHash = capturedUpdate.$set.passwordHash;
  assert.equal(typeof newHash, "string");
  assert.notEqual(newHash, "NewPassword1");
  assert.ok(await bcrypt.compare("NewPassword1", newHash));
  assert.ok(!JSON.stringify(res.body).includes(token));
  assert.ok(!JSON.stringify(res.body).includes(tokenHash));
});

test("reset-password enforces the password policy", async () => {
  const { token } = generateResetToken();
  User.findOneAndUpdate = async () => null;

  for (const password of ["short", "noUppercase1", "NOLOWERCASE1", ""]) {
    const res = makeRes();
    await resetPassword({ body: { token, password } }, res, () => {});
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
  }
});

test("reset-password rejects invalid, expired, or used tokens with a generic 400", async () => {
  User.findOneAndUpdate = async () => null;

  for (const token of ["", "not-a-valid-token", "abc"]) {
    const res = makeRes();
    await resetPassword({ body: { token, password: "NewPassword1" } }, res, () => {});
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.success, false);
    assert.equal(res.body.message, "Password reset is invalid or has expired.");
  }

  const { token: usedToken } = generateResetToken();
  const res = makeRes();
  await resetPassword({ body: { token: usedToken, password: "NewPassword1" } }, res, () => {});
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
});

test("reset-password allows only one successful use of a token", async () => {
  const { token, tokenHash } = generateResetToken();
  let callCount = 0;
  User.findOneAndUpdate = async () => {
    callCount += 1;
    return callCount === 1 ? eligibleUser : null;
  };

  const first = makeRes();
  await resetPassword({ body: { token, password: "NewPassword1" } }, first, () => {});
  assert.equal(first.statusCode, 200);

  const second = makeRes();
  await resetPassword({ body: { token, password: "NewPassword2" } }, second, () => {});
  assert.equal(second.statusCode, 400);
  assert.equal(callCount, 2);
});

test("reset-password does not auto-login or issue cookies", async () => {
  const { token } = generateResetToken();
  User.findOneAndUpdate = async () => eligibleUser;

  const res = makeRes();
  await resetPassword({ body: { token, password: "NewPassword1" } }, res, () => {});
  assert.equal(res.statusCode, 200);
  assert.equal(res.cookies.length, 0);
  assert.equal(res.body.data, undefined);
});

test("authenticate rejects access tokens issued before a password change", async () => {
  const secret = process.env.JWT_ACCESS_SECRET;
  const oldIat = Math.floor(Date.now() / 1000) - 100;
  const oldToken = jwt.sign(
    { sub: "user-eligible", role: "customer", type: "access", iat: oldIat },
    secret,
    { expiresIn: "15m" }
  );

  const user = {
    ...eligibleUser,
    passwordChangedAt: new Date(),
    toPublicJSON() {
      return { id: this._id };
    },
  };
  User.findById = async () => user;

  const res = makeRes();
  await authenticate(
    { headers: { authorization: `Bearer ${oldToken}` } },
    res,
    () => {}
  );
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
});

test("authenticate accepts an access token issued after a password change", async () => {
  const secret = process.env.JWT_ACCESS_SECRET;
  const user = {
    ...eligibleUser,
    passwordChangedAt: new Date(),
    toPublicJSON() {
      return { id: this._id };
    },
  };
  User.findById = async () => user;

  const token = signAccessToken(user);
  const decoded = verifyAccessToken(token);
  assert.ok(decoded.iat >= Math.floor(user.passwordChangedAt.getTime() / 1000) - 1);

  const res = makeRes();
  let nextCalled = false;
  await authenticate(
    { headers: { authorization: `Bearer ${token}` } },
    res,
    () => {
      nextCalled = true;
    }
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 0);
});

test("forgot-password rate limit is per-IP and per-normalized-email", async () => {
  const ipLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 2,
    keyGenerator: (req) => `ip:${req.ip || "unknown"}`,
  });
  const emailLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 1,
    keyGenerator: (req) =>
      `email:${createHashValue(String(req.body?.email || "").trim().toLowerCase())}`,
  });

  const makeReq = (ip, email) => ({
    ip,
    body: { email },
  });
  const makeResLimiter = () => ({
    statusCode: 0,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      this.headers = this.headers || {};
      this.headers[name] = value;
      return this;
    },
    json() {
      return this;
    },
  });

  const res1 = makeResLimiter();
  ipLimiter(makeReq("1.2.3.4", "a@example.com"), res1, () => {});
  const res2 = makeResLimiter();
  ipLimiter(makeReq("1.2.3.4", "a@example.com"), res2, () => {});
  const res3 = makeResLimiter();
  ipLimiter(makeReq("1.2.3.4", "a@example.com"), res3, () => {});
  assert.equal(res3.statusCode, 429);

  const emailRes1 = makeResLimiter();
  emailLimiter(makeReq("1.2.3.4", "A@Example.com"), emailRes1, () => {});
  const emailRes2 = makeResLimiter();
  emailLimiter(makeReq("5.6.7.8", "a@example.com"), emailRes2, () => {});
  assert.equal(emailRes2.statusCode, 429);
});

test("reset-password rate limit is per-IP and per-token hash", async () => {
  const ipLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 2,
    keyGenerator: (req) => `ip:${req.ip || "unknown"}`,
  });
  const tokenLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 1,
    keyGenerator: (req) => `token:${createHashValue(String(req.body?.token || ""))}`,
  });

  const makeReq = (ip, token) => ({ ip, body: { token } });
  const makeResLimiter = () => ({
    statusCode: 0,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(name, value) {
      this.headers = this.headers || {};
      this.headers[name] = value;
      return this;
    },
    json() {
      return this;
    },
  });

  const res1 = makeResLimiter();
  ipLimiter(makeReq("1.2.3.4", "token-a"), res1, () => {});
  const res2 = makeResLimiter();
  ipLimiter(makeReq("1.2.3.4", "token-b"), res2, () => {});
  const res3 = makeResLimiter();
  ipLimiter(makeReq("1.2.3.4", "token-c"), res3, () => {});
  assert.equal(res3.statusCode, 429);

  const tokenRes1 = makeResLimiter();
  tokenLimiter(makeReq("1.2.3.4", "token-x"), tokenRes1, () => {});
  const tokenRes2 = makeResLimiter();
  tokenLimiter(makeReq("9.9.9.9", "token-x"), tokenRes2, () => {});
  assert.equal(tokenRes2.statusCode, 429);
});

function createHashValue(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}
