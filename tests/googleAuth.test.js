import test from "node:test";
import assert from "node:assert/strict";
import { OAuth2Client } from "google-auth-library";

import User from "../src/models/User.js";
import {
  googleAuthCallback,
  googleAuthStart,
} from "../src/controllers/authController.js";
import { getGoogleAuthUrl, verifyGoogleAuthCode } from "../src/services/googleAuthService.js";
import { OAUTH_STATE_COOKIE } from "../src/utils/constants.js";

const originalGenerateAuthUrl = OAuth2Client.prototype.generateAuthUrl;
const originalGetToken = OAuth2Client.prototype.getToken;
const originalVerifyIdToken = OAuth2Client.prototype.verifyIdToken;
const originalFindOne = User.findOne;
const originalSave = User.prototype.save;

let savedUser;

// This test file runs in its own Node test process and uses dummy credentials only.
process.env.GOOGLE_CLIENT_ID = "unit-test-client-id";
process.env.GOOGLE_CLIENT_SECRET = "unit-test-client-secret";
process.env.GOOGLE_CALLBACK_URL = "http://localhost:5000/api/auth/google/callback";
process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_REFRESH_SECRET = "unit-test-refresh-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";
process.env.JWT_REFRESH_EXPIRES_IN = "7d";
process.env.CLIENT_URL = "http://localhost:3000";

function makeResponse() {
  return {
    statusCode: 0,
    body: null,
    cookies: [],
    clearedCookies: [],
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    redirect(code, url) {
      this.statusCode = code;
      this.redirectUrl = url;
      return this;
    },
    cookie(name, value, options) {
      this.cookies.push({ name, value, options });
      return this;
    },
    clearCookie(name, options) {
      this.clearedCookies.push({ name, options });
      return this;
    },
  };
}

function makeCallbackRequest({ state, cookieState, code, accept = "application/json" } = {}) {
  return {
    query: { state, ...(code === undefined ? {} : { code }) },
    cookies: cookieState === undefined ? {} : { [OAUTH_STATE_COOKIE]: cookieState },
    headers: { accept },
  };
}

async function invokeCallback(req) {
  const res = makeResponse();
  let nextError;
  await googleAuthCallback(req, res, (error) => {
    nextError = error;
  });
  return { res, nextError };
}

test.beforeEach(() => {
  OAuth2Client.prototype.generateAuthUrl = () => "https://accounts.google.test/authorize";
  OAuth2Client.prototype.getToken = async () => ({ tokens: { id_token: "mock-id-token" } });
  OAuth2Client.prototype.verifyIdToken = async () => ({
    getPayload: () => ({
      sub: "google-user-123",
      email: "Shopper@Example.com",
      email_verified: true,
      name: "Example Shopper",
      picture: "https://images.example.test/avatar.png",
    }),
  });
  User.findOne = () => ({ select: async () => null });
  User.prototype.save = async function () {
    savedUser = this;
    return this;
  };
});

test.afterEach(() => {
  OAuth2Client.prototype.generateAuthUrl = originalGenerateAuthUrl;
  OAuth2Client.prototype.getToken = originalGetToken;
  OAuth2Client.prototype.verifyIdToken = originalVerifyIdToken;
  User.findOne = originalFindOne;
  User.prototype.save = originalSave;
  savedUser = undefined;
});

test("Google start creates a random state, embeds it in the auth URL, and stores an HTTP-only state cookie", async () => {
  let authOptions;
  OAuth2Client.prototype.generateAuthUrl = (options) => {
    authOptions = options;
    return "https://accounts.google.test/authorize";
  };

  const res = makeResponse();
  let nextError;
  await googleAuthStart({}, res, (error) => {
    nextError = error;
  });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 302);
  assert.equal(res.redirectUrl, "https://accounts.google.test/authorize");
  assert.match(authOptions.state, /^[a-f0-9]{64}$/);
  assert.deepEqual(authOptions.scope, ["openid", "email", "profile"]);
  const stateCookie = res.cookies.find(({ name }) => name === OAUTH_STATE_COOKIE);
  assert.equal(stateCookie.value, authOptions.state);
  assert.equal(stateCookie.options.httpOnly, true);
});

test("Google auth URL uses the requested state and expected consent options", () => {
  let authOptions;
  OAuth2Client.prototype.generateAuthUrl = (options) => {
    authOptions = options;
    return "mock-auth-url";
  };

  assert.equal(getGoogleAuthUrl("state-from-test"), "mock-auth-url");
  assert.equal(authOptions.state, "state-from-test");
  assert.equal(authOptions.access_type, "online");
  assert.equal(authOptions.prompt, "select_account");
});

test("Google callback rejects missing and invalid state cookies before token exchange", async (t) => {
  let tokenCalls = 0;
  OAuth2Client.prototype.getToken = async () => {
    tokenCalls += 1;
    return { tokens: { id_token: "mock-id-token" } };
  };

  for (const [name, req] of [
    ["missing state", makeCallbackRequest({ code: "mock-code" })],
    ["missing cookie", makeCallbackRequest({ state: "expected", code: "mock-code" })],
    ["empty cookie", makeCallbackRequest({ state: "expected", cookieState: "", code: "mock-code" })],
  ]) {
    await t.test(name, async () => {
      const { res } = await invokeCallback(req);
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.code, "invalid_oauth_state");
    });
  }
  assert.equal(tokenCalls, 0);
});

test("Google callback rejects a state mismatch before token exchange", async () => {
  let tokenCalls = 0;
  OAuth2Client.prototype.getToken = async () => {
    tokenCalls += 1;
    return { tokens: { id_token: "mock-id-token" } };
  };

  const { res } = await invokeCallback(
    makeCallbackRequest({ state: "state-a", cookieState: "state-b", code: "mock-code" })
  );

  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, "invalid_oauth_state");
  assert.equal(tokenCalls, 0);
});

test("Google callback rejects missing and invalid authorization codes", async (t) => {
  let tokenCalls = 0;
  OAuth2Client.prototype.getToken = async () => {
    tokenCalls += 1;
    return { tokens: { id_token: "mock-id-token" } };
  };

  for (const [name, code] of [["missing", undefined], ["empty", "  "], ["non-string", ["code"]]]) {
    await t.test(name, async () => {
      const { res } = await invokeCallback(
        makeCallbackRequest({ state: "same", cookieState: "same", code })
      );
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.code, "missing_oauth_code");
    });
  }
  assert.equal(tokenCalls, 0);
});

test("Google token exchange failures return a safe callback error", async () => {
  OAuth2Client.prototype.getToken = async () => {
    throw new Error("provider detail containing super-secret-provider-token");
  };

  const { res } = await invokeCallback(
    makeCallbackRequest({ state: "same", cookieState: "same", code: "mock-code" })
  );
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "google_verification_failed");
  assert.doesNotMatch(JSON.stringify(res.body), /super-secret-provider-token|provider detail|id_token/);
});

test("Google ID-token verification failures are sanitized", async () => {
  OAuth2Client.prototype.verifyIdToken = async () => {
    throw new Error("provider response includes mock-id-token");
  };

  await assert.rejects(
    verifyGoogleAuthCode("mock-code"),
    (error) => {
      assert.equal(error.statusCode, 401);
      assert.doesNotMatch(error.message, /mock-id-token|provider response/);
      return true;
    }
  );
});

test("verified Google identity is normalized and provisions a customer session", async () => {
  const { res, nextError } = await invokeCallback(
    makeCallbackRequest({ state: "same", cookieState: "same", code: "mock-code" })
  );

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.user.email, "shopper@example.com");
  assert.equal(res.body.data.user.role, "customer");
  assert.equal(res.body.data.user.authProvider, "google");
  assert.equal(savedUser.googleId, "google-user-123");
  assert.equal(res.cookies.length, 2);
  assert.equal(res.clearedCookies.some(({ name }) => name === OAUTH_STATE_COOKIE), true);
});

test("Google token verification rejects unverified email claims", async () => {
  OAuth2Client.prototype.verifyIdToken = async () => ({
    getPayload: () => ({ sub: "google-user-123", email: "shopper@example.com", email_verified: false }),
  });

  await assert.rejects(
    verifyGoogleAuthCode("mock-code"),
    (error) => error.statusCode === 401 && /not verified/.test(error.message)
  );
});
