import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";

import User from "../src/models/User.js";
import { logout, refresh } from "../src/controllers/authController.js";
import { hashRefreshToken, signRefreshToken } from "../src/lib/jwt.js";
import {
  MAX_ACTIVE_REFRESH_TOKENS,
  MAX_RECENT_REFRESH_ROTATIONS,
  REFRESH_TOKEN_COOKIE,
  REFRESH_TOKEN_REUSE_GRACE_MS,
} from "../src/utils/constants.js";

// Dummy values used only to exercise token signing/verification in tests.
process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_REFRESH_SECRET = "unit-test-refresh-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";
process.env.JWT_REFRESH_EXPIRES_IN = "7d";

const USER_ID = "507f1f77bcf86cd799439011";
const HOUR_MS = 60 * 60 * 1000;

const originalFindById = User.findById;
const originalFindOneAndUpdate = User.findOneAndUpdate;
const originalUpdateOne = User.updateOne;

test.afterEach(() => {
  User.findById = originalFindById;
  User.findOneAndUpdate = originalFindOneAndUpdate;
  User.updateOne = originalUpdateOne;
});

function futureDate(ms = HOUR_MS) {
  return new Date(Date.now() + ms);
}

function createUser(overrides = {}) {
  const user = {
    _id: USER_ID,
    name: "Jane Doe",
    email: "jane@example.com",
    role: "customer",
    isActive: true,
    refreshTokens: [],
    recentRefreshRotations: [],
    toPublicJSON() {
      return {
        id: USER_ID,
        name: user.name,
        email: user.email,
        role: user.role,
      };
    },
    ...overrides,
  };

  return user;
}

function createRes() {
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
    cookie(name, value) {
      this.cookies.push({ name, value });
    },
    clearCookie(name) {
      this.clearedCookies.push(name);
    },
  };
}

function activeEntry(token, ms = HOUR_MS) {
  return {
    tokenHash: hashRefreshToken(token),
    expiresAt: futureDate(ms),
    createdAt: new Date(),
  };
}

function rotationRecord(rotatedToken, replacementHash, rotatedAt = new Date()) {
  return {
    tokenHash: hashRefreshToken(rotatedToken),
    replacedByTokenHash: replacementHash,
    rotatedAt,
  };
}

/**
 * Test double for the two Mongoose calls the refresh flow relies on. It models
 * the documented MongoDB semantics rather than the implementation details:
 * a filter with $elemMatch only matches while the hash is still active, and a
 * pipeline update rewrites the arrays atomically. This is a mocked test
 * harness, not a real MongoDB integration test.
 */
function createStore(user) {
  const calls = { rotations: 0, revocations: 0 };

  function filterMatches(filter, now) {
    if (String(filter._id) !== String(user._id)) return false;
    if (filter.isActive === true && user.isActive !== true) return false;

    const match = filter.refreshTokens?.$elemMatch;
    if (!match) return true;

    const cutoff = new Date(match.expiresAt.$gt);
    return (user.refreshTokens || []).some(
      (entry) =>
        entry.tokenHash === match.tokenHash &&
        new Date(entry.expiresAt) > cutoff
    );
  }

  function applyRotationPipeline(pipeline) {
    // The rotation must be an aggregation pipeline: $pull and $push cannot
    // target the same array path in one classic update document.
    assert.ok(
      Array.isArray(pipeline),
      "refresh rotation must use an aggregation pipeline"
    );
    assert.equal(pipeline.length, 1);

    const setStage = pipeline[0].$set;
    assert.ok(setStage, "rotation pipeline must use a $set stage");

    // Active refresh-token array rewrite.
    const slice = setStage.refreshTokens.$slice;
    assert.ok(Array.isArray(slice), "refreshTokens must be rewritten with $slice");

    const concat = slice[0].$concatArrays;
    assert.ok(
      Array.isArray(concat),
      "refreshTokens must be rebuilt with $concatArrays"
    );

    const filterStage = concat[0].$filter;
    assert.ok(filterStage, "refreshTokens must be filtered with $filter");
    assert.equal(concat[1].length, 1, "exactly one new entry must be appended");

    const newEntry = concat[1][0];
    const limit = slice[1];
    const removedHash = filterStage.cond.$and[0].$ne[1];
    const cutoff = new Date(filterStage.cond.$and[1].$gt[1]);

    const kept = (user.refreshTokens || []).filter(
      (entry) =>
        entry.tokenHash !== removedHash && new Date(entry.expiresAt) > cutoff
    );
    const next = [...kept, newEntry];

    user.refreshTokens = limit < 0 ? next.slice(limit) : next.slice(0, limit);

    // Recent rotation grace-record array rewrite (same atomic pipeline stage).
    const rotationsSlice = setStage.recentRefreshRotations?.$slice;
    assert.ok(
      Array.isArray(rotationsSlice),
      "recentRefreshRotations must be rewritten with $slice"
    );

    const rotationsConcat = rotationsSlice[0].$concatArrays;
    assert.ok(
      Array.isArray(rotationsConcat),
      "recentRefreshRotations must be rebuilt with $concatArrays"
    );

    const rotationFilter = rotationsConcat[0].$filter;
    assert.ok(rotationFilter, "recentRefreshRotations must be filtered");
    assert.equal(
      rotationsConcat[1].length,
      1,
      "exactly one new rotation record must be appended"
    );

    const newRotation = rotationsConcat[1][0];
    const rotationLimit = rotationsSlice[1];
    const graceCutoff = new Date(rotationFilter.cond.$gt[1]);

    const keptRotations = (user.recentRefreshRotations || []).filter(
      (rotation) => new Date(rotation.rotatedAt) > graceCutoff
    );
    const nextRotations = [...keptRotations, newRotation];

    user.recentRefreshRotations =
      rotationLimit < 0
        ? nextRotations.slice(rotationLimit)
        : nextRotations.slice(0, rotationLimit);

    calls.rotations += 1;

    return user;
  }

  function snapshotUser() {
    return {
      ...user,
      refreshTokens: (user.refreshTokens || []).map((entry) => ({ ...entry })),
      recentRefreshRotations: (user.recentRefreshRotations || []).map(
        (rotation) => ({ ...rotation })
      ),
    };
  }

  const fakeUserModel = {
    findById() {
      return { select: async () => snapshotUser() };
    },
    findOneAndUpdate(filter, pipeline, options) {
      assert.equal(
        options?.updatePipeline,
        true,
        "the rotation query must enable Mongoose's updatePipeline option"
      );
      assert.equal(
        options?.returnDocument,
        "after",
        "the rotation query must return the updated document"
      );
      return {
        select: async () => {
          if (!filterMatches(filter, new Date())) return null;
          return applyRotationPipeline(pipeline);
        },
      };
    },
    updateOne(_filter, update) {
      if (update?.$pull?.refreshTokens?.tokenHash) {
        const tokenHash = update.$pull.refreshTokens.tokenHash;
        const before = user.refreshTokens.length;
        user.refreshTokens = user.refreshTokens.filter(
          (entry) => entry.tokenHash !== tokenHash
        );
        return { modifiedCount: before - user.refreshTokens.length };
      }

      if (
        Array.isArray(update?.$set?.refreshTokens) &&
        Array.isArray(update?.$set?.recentRefreshRotations)
      ) {
        user.refreshTokens = [];
        user.recentRefreshRotations = [];
        calls.revocations += 1;
        return { modifiedCount: 1 };
      }

      throw new Error(`Unexpected updateOne call: ${JSON.stringify(update)}`);
    },
  };

  User.findById = fakeUserModel.findById;
  User.findOneAndUpdate = fakeUserModel.findOneAndUpdate;
  User.updateOne = fakeUserModel.updateOne;

  return { calls, user };
}

async function callRefresh(res, token) {
  let captured = null;
  const req =
    token === undefined ? { cookies: {}, headers: {} } : {
      cookies: { [REFRESH_TOKEN_COOKIE]: token },
      headers: {},
    };

  await refresh(req, res, (error) => {
    captured = error;
  });

  return captured;
}

function refreshCookie(res) {
  return res.cookies.find((cookie) => cookie.name === "gb_refresh_token")?.value;
}

test("normal refresh succeeds and rotates the token", async () => {
  const oldToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({ refreshTokens: [activeEntry(oldToken)] });
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, oldToken);

  assert.equal(error, null);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.user.id, USER_ID);
  assert.equal(store.calls.rotations, 1);
  assert.equal(store.calls.revocations, 0);
  assert.deepEqual(
    res.cookies.map((cookie) => cookie.name).sort(),
    ["gb_access_token", "gb_refresh_token"]
  );
  assert.equal(res.clearedCookies.length, 0);
});

test("the rotated token is stored as a SHA-256 hash, never raw", async () => {
  const oldToken = signRefreshToken({ _id: USER_ID });
  const oldHash = hashRefreshToken(oldToken);
  const user = createUser({ refreshTokens: [activeEntry(oldToken)] });
  createStore(user);
  const res = createRes();

  await callRefresh(res, oldToken);

  const newToken = refreshCookie(res);
  assert.ok(newToken, "a new refresh cookie must be issued");
  assert.notEqual(newToken, oldToken);

  assert.equal(user.refreshTokens.length, 1);
  assert.equal(user.refreshTokens[0].tokenHash, hashRefreshToken(newToken));
  assert.notEqual(user.refreshTokens[0].tokenHash, newToken);
  assert.equal(user.refreshTokens[0].tokenHash.length, 64);
  assert.equal(
    JSON.stringify(user.refreshTokens).includes(newToken),
    false,
    "the raw refresh token must never be persisted"
  );

  assert.equal(user.recentRefreshRotations.length, 1);
  const [rotation] = user.recentRefreshRotations;
  assert.equal(rotation.tokenHash, oldHash);
  assert.equal(rotation.replacedByTokenHash, hashRefreshToken(newToken));
  assert.ok(rotation.rotatedAt instanceof Date);
  assert.equal(
    JSON.stringify(user.recentRefreshRotations).includes(newToken),
    false,
    "rotation grace records must never contain a raw refresh token"
  );
});

test("a concurrent duplicate refresh does not revoke sessions or clear cookies", async () => {
  const oldToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({ refreshTokens: [activeEntry(oldToken)] });
  const store = createStore(user);

  const winner = createRes();
  await callRefresh(winner, oldToken);
  assert.equal(winner.statusCode, 200);

  const tokensAfterWinner = [...user.refreshTokens];

  const loser = createRes();
  const error = await callRefresh(loser, oldToken);

  assert.equal(error, null);
  assert.equal(loser.statusCode, 200);
  assert.equal(
    loser.cookies.length,
    0,
    "the losing request must not mint or overwrite cookies"
  );
  assert.equal(
    loser.clearedCookies.length,
    0,
    "the losing request must not clear the winner's cookies"
  );
  assert.equal(store.calls.revocations, 0);
  assert.equal(user.refreshTokens.length, tokensAfterWinner.length);
  assert.deepEqual(user.refreshTokens, tokensAfterWinner);
});

test("a request that read the token before the winner rotated it is not treated as replay", async () => {
  const oldToken = signRefreshToken({ _id: USER_ID });
  const oldEntry = activeEntry(oldToken);
  const user = createUser({ refreshTokens: [oldEntry] });
  const store = createStore(user);

  const winner = createRes();
  await callRefresh(winner, oldToken);
  assert.equal(winner.statusCode, 200);

  const tokensAfterWinner = user.refreshTokens.map((entry) => ({ ...entry }));

  // The loser loaded the document before the winner committed, so its first
  // read still shows the pre-rotation token list and no grace records.
  const staleDoc = createUser({
    refreshTokens: [{ ...oldEntry }],
    recentRefreshRotations: [],
  });
  const liveFindById = User.findById;
  let servedStale = false;
  User.findById = () => ({
    select: async () => {
      if (!servedStale) {
        servedStale = true;
        return staleDoc;
      }
      return liveFindById().select();
    },
  });

  const loser = createRes();
  const error = await callRefresh(loser, oldToken);

  assert.equal(servedStale, true);
  assert.equal(error, null);
  assert.equal(loser.statusCode, 200);
  assert.equal(loser.cookies.length, 0);
  assert.equal(loser.clearedCookies.length, 0);
  assert.equal(store.calls.revocations, 0);
  assert.deepEqual(user.refreshTokens, tokensAfterWinner);
});

test("Device A rotates, Device B rotates, then a delayed duplicate of A does not revoke either session", async () => {
  const tokenA = signRefreshToken({ _id: USER_ID });
  const tokenB = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    refreshTokens: [activeEntry(tokenA), activeEntry(tokenB)],
  });
  const store = createStore(user);

  // 1) Device A rotates its token.
  const resA = createRes();
  const errorA = await callRefresh(resA, tokenA);
  assert.equal(errorA, null);
  assert.equal(resA.statusCode, 200);
  const rotatedA = refreshCookie(resA);
  assert.ok(rotatedA, "Device A must receive its rotated refresh token");

  // 2) Device B rotates a different token shortly afterward.
  const resB = createRes();
  const errorB = await callRefresh(resB, tokenB);
  assert.equal(errorB, null);
  assert.equal(resB.statusCode, 200);
  const rotatedB = refreshCookie(resB);
  assert.ok(rotatedB, "Device B must receive its rotated refresh token");

  assert.equal(store.calls.rotations, 2);
  assert.equal(store.calls.revocations, 0);
  assert.equal(user.recentRefreshRotations.length, 2);
  const tokensBeforeDuplicate = user.refreshTokens.map((entry) => ({
    ...entry,
  }));

  // 3) A delayed duplicate of Device A's ORIGINAL token arrives within grace.
  const duplicateA = createRes();
  const duplicateError = await callRefresh(duplicateA, tokenA);

  assert.equal(duplicateError, null);
  assert.equal(duplicateA.statusCode, 200);
  assert.equal(
    duplicateA.cookies.length,
    0,
    "the duplicate must not issue cookies"
  );
  assert.equal(
    duplicateA.clearedCookies.length,
    0,
    "the duplicate must not clear cookies"
  );
  assert.equal(store.calls.rotations, 2, "the duplicate must not rotate again");
  assert.equal(
    store.calls.revocations,
    0,
    "the duplicate must not revoke any session"
  );

  // Both devices' rotated sessions must remain active and untouched.
  assert.deepEqual(user.refreshTokens, tokensBeforeDuplicate);
  assert.equal(user.refreshTokens.length, 2);
  assert.ok(
    user.refreshTokens.some(
      (entry) => entry.tokenHash === hashRefreshToken(rotatedA)
    ),
    "Device A's rotated session must remain active"
  );
  assert.ok(
    user.refreshTokens.some(
      (entry) => entry.tokenHash === hashRefreshToken(rotatedB)
    ),
    "Device B's rotated session must remain active"
  );
  assert.equal(
    user.refreshTokens.some(
      (entry) => entry.tokenHash === hashRefreshToken(tokenA)
    ),
    false
  );
  assert.equal(
    user.refreshTokens.some(
      (entry) => entry.tokenHash === hashRefreshToken(tokenB)
    ),
    false
  );

  // Both rotation records are retained so either device's duplicate is benign.
  assert.deepEqual(
    user.recentRefreshRotations
      .map((rotation) => rotation.tokenHash)
      .sort(),
    [hashRefreshToken(tokenA), hashRefreshToken(tokenB)].sort()
  );
});

test("a small timestamp skew between concurrent requests does not turn a recent duplicate into a replay", async () => {
  const oldToken = signRefreshToken({ _id: USER_ID });
  const replacementToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    refreshTokens: [activeEntry(replacementToken)],
    recentRefreshRotations: [
      // Simulates the winner's rotation timestamp being marginally ahead of
      // the loser's captured `now` (or minor cross-instance clock skew).
      rotationRecord(
        oldToken,
        hashRefreshToken(replacementToken),
        new Date(Date.now() + 5)
      ),
    ],
  });
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, oldToken);

  assert.equal(error, null);
  assert.equal(res.statusCode, 200);
  assert.equal(res.cookies.length, 0);
  assert.equal(res.clearedCookies.length, 0);
  assert.equal(store.calls.revocations, 0);
  assert.equal(user.refreshTokens.length, 1);
  assert.equal(user.refreshTokens[0].tokenHash, hashRefreshToken(replacementToken));
});

test("stale rotation grace records are pruned and recent records are bounded", async () => {
  const activeToken = signRefreshToken({ _id: USER_ID });
  const staleRotatedToken = signRefreshToken({ _id: USER_ID });
  const staleRotation = rotationRecord(
    staleRotatedToken,
    "d".repeat(64),
    new Date(Date.now() - REFRESH_TOKEN_REUSE_GRACE_MS - 1000)
  );
  const freshRotations = Array.from(
    { length: MAX_RECENT_REFRESH_ROTATIONS },
    () =>
      rotationRecord(
        signRefreshToken({ _id: USER_ID }),
        "c".repeat(64),
        new Date(Date.now() - 1000)
      )
  );
  const user = createUser({
    refreshTokens: [activeEntry(activeToken)],
    recentRefreshRotations: [staleRotation, ...freshRotations],
  });
  createStore(user);
  const res = createRes();

  const error = await callRefresh(res, activeToken);

  assert.equal(error, null);
  assert.equal(res.statusCode, 200);
  assert.equal(
    user.recentRefreshRotations.length,
    MAX_RECENT_REFRESH_ROTATIONS,
    "grace records must stay bounded"
  );
  assert.equal(
    user.recentRefreshRotations.some(
      (rotation) => rotation.tokenHash === staleRotation.tokenHash
    ),
    false,
    "records older than REFRESH_TOKEN_REUSE_GRACE_MS must be pruned"
  );
  assert.equal(
    user.recentRefreshRotations.some(
      (rotation) => rotation.tokenHash === freshRotations[0].tokenHash
    ),
    false,
    "the oldest fresh record must be evicted when the cap is exceeded"
  );
  assert.deepEqual(
    user.recentRefreshRotations.slice(0, -1).map((r) => r.tokenHash),
    freshRotations.slice(1).map((r) => r.tokenHash)
  );
  const newest = user.recentRefreshRotations.at(-1);
  assert.equal(newest.tokenHash, hashRefreshToken(activeToken));
  assert.equal(newest.replacedByTokenHash, hashRefreshToken(refreshCookie(res)));
});

test("real Mongoose accepts the rotation pipeline query with updatePipeline enabled", async () => {
  const oldToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({ refreshTokens: [activeEntry(oldToken)] });
  createStore(user);

  const captured = [];
  const fakeFindOneAndUpdate = User.findOneAndUpdate;
  User.findOneAndUpdate = function captureFindOneAndUpdate(
    filter,
    update,
    options
  ) {
    captured.push({ filter, update, options });
    return fakeFindOneAndUpdate.call(this, filter, update, options);
  };

  const res = createRes();
  const error = await callRefresh(res, oldToken);

  assert.equal(error, null);
  assert.equal(captured.length, 1);
  const { filter, update, options } = captured[0];

  assert.equal(options.updatePipeline, true);
  assert.equal(options.returnDocument, "after");
  assert.equal(options.new, undefined);
  assert.ok(
    Array.isArray(update),
    "the rotation must use an aggregation pipeline update array"
  );

  // Build the query with the REAL Mongoose statics (no database connection is
  // used or required for query construction). This is not a live MongoDB test.
  let query;
  assert.doesNotThrow(() => {
    query = originalFindOneAndUpdate.call(User, filter, update, options);
  });
  assert.equal(query._mongooseOptions.updatePipeline, true);
  assert.equal(query.getOptions().returnDocument, "after");

  // Ensure the test double is restored before the afterEach hook runs.
  User.findOneAndUpdate = originalFindOneAndUpdate;
});

test("rotating one session leaves other active sessions intact", async () => {
  const tokenA = signRefreshToken({ _id: USER_ID });
  const tokenB = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    refreshTokens: [activeEntry(tokenA), activeEntry(tokenB)],
  });
  createStore(user);

  const res = createRes();
  await callRefresh(res, tokenA);

  assert.equal(res.statusCode, 200);
  assert.equal(user.refreshTokens.length, 2);
  assert.ok(
    user.refreshTokens.some(
      (entry) => entry.tokenHash === hashRefreshToken(tokenB)
    ),
    "the other device's token must survive"
  );
  assert.ok(
    user.refreshTokens.some(
      (entry) => entry.tokenHash === hashRefreshToken(refreshCookie(res))
    )
  );
  assert.equal(
    user.refreshTokens.some(
      (entry) => entry.tokenHash === hashRefreshToken(tokenA)
    ),
    false
  );
});

test("the active token list never exceeds MAX_ACTIVE_REFRESH_TOKENS", async () => {
  const tokens = Array.from({ length: MAX_ACTIVE_REFRESH_TOKENS }, () =>
    signRefreshToken({ _id: USER_ID })
  );
  const user = createUser({
    refreshTokens: tokens.map((token) => activeEntry(token)),
  });
  createStore(user);

  const res = createRes();
  await callRefresh(res, tokens[0]);

  assert.equal(res.statusCode, 200);
  assert.equal(user.refreshTokens.length, MAX_ACTIVE_REFRESH_TOKENS);
  assert.ok(
    user.refreshTokens.some(
      (entry) => entry.tokenHash === hashRefreshToken(refreshCookie(res))
    )
  );
});

test("replay outside the grace window revokes every session even when its replacement is active", async () => {
  const replayedToken = signRefreshToken({ _id: USER_ID });
  const otherDeviceToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    refreshTokens: [activeEntry(otherDeviceToken)],
    recentRefreshRotations: [
      rotationRecord(
        replayedToken,
        hashRefreshToken(otherDeviceToken),
        new Date(Date.now() - REFRESH_TOKEN_REUSE_GRACE_MS - 1000)
      ),
    ],
  });
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, replayedToken);

  assert.ok(error);
  assert.equal(error.statusCode, 401);
  assert.equal(res.statusCode, 0);
  assert.equal(store.calls.revocations, 1);
  assert.deepEqual(user.refreshTokens, []);
  assert.deepEqual(user.recentRefreshRotations, []);
  assert.deepEqual(res.clearedCookies.sort(), [
    "gb_access_token",
    "gb_refresh_token",
  ]);
});

test("a recorded rotation just past the grace window is treated as replay", async () => {
  const replayedToken = signRefreshToken({ _id: USER_ID });
  const replacementToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    refreshTokens: [activeEntry(replacementToken)],
    recentRefreshRotations: [
      rotationRecord(
        replayedToken,
        hashRefreshToken(replacementToken),
        new Date(Date.now() - REFRESH_TOKEN_REUSE_GRACE_MS - 1)
      ),
    ],
  });
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, replayedToken);

  assert.equal(error.statusCode, 401);
  assert.equal(store.calls.revocations, 1);
  assert.deepEqual(user.refreshTokens, []);
  assert.deepEqual(user.recentRefreshRotations, []);
  assert.deepEqual(res.clearedCookies.sort(), [
    "gb_access_token",
    "gb_refresh_token",
  ]);
});

test("an unknown but well-formed token is treated as replay", async () => {
  const unknownToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    refreshTokens: [activeEntry(signRefreshToken({ _id: USER_ID }))],
  });
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, unknownToken);

  assert.equal(error.statusCode, 401);
  assert.equal(store.calls.revocations, 1);
  assert.deepEqual(user.refreshTokens, []);
  assert.deepEqual(user.recentRefreshRotations, []);
});

test("a duplicate whose replacement is already gone does not wipe other sessions", async () => {
  const oldToken = signRefreshToken({ _id: USER_ID });
  const otherDeviceToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    refreshTokens: [activeEntry(otherDeviceToken)],
    recentRefreshRotations: [
      rotationRecord(oldToken, "b".repeat(64), new Date()),
    ],
  });
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, oldToken);

  assert.equal(error.statusCode, 401);
  assert.equal(res.statusCode, 0);
  assert.equal(store.calls.revocations, 0);
  assert.equal(user.refreshTokens.length, 1);
  assert.equal(
    res.clearedCookies.length,
    0,
    "a dead session must not clear another live session's cookies"
  );
});

test("invalid refresh tokens are rejected and cookies cleared", async () => {
  const user = createUser();
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, "not-a-jwt");

  assert.equal(error.statusCode, 401);
  assert.equal(store.calls.rotations, 0);
  assert.equal(store.calls.revocations, 0);
  assert.deepEqual(res.clearedCookies.sort(), [
    "gb_access_token",
    "gb_refresh_token",
  ]);
});

test("expired refresh tokens are rejected and cookies cleared", async () => {
  const expiredToken = jwt.sign(
    { sub: USER_ID, jti: "expired-jti", type: "refresh" },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: -10 }
  );
  const user = createUser({ refreshTokens: [activeEntry(expiredToken)] });
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, expiredToken);

  assert.equal(error.statusCode, 401);
  assert.equal(store.calls.rotations, 0);
  assert.equal(store.calls.revocations, 0);
  assert.deepEqual(res.clearedCookies.sort(), [
    "gb_access_token",
    "gb_refresh_token",
  ]);
});

test("a missing refresh token is rejected", async () => {
  const user = createUser();
  createStore(user);
  const res = createRes();

  const error = await callRefresh(res, undefined);

  assert.equal(error.statusCode, 401);
  assert.equal(res.statusCode, 0);
});

test("deactivated accounts cannot refresh", async () => {
  const token = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    isActive: false,
    refreshTokens: [activeEntry(token)],
    recentRefreshRotations: [rotationRecord(token, "e".repeat(64), new Date())],
  });
  const store = createStore(user);
  const res = createRes();

  const error = await callRefresh(res, token);

  assert.equal(error.statusCode, 403);
  assert.equal(store.calls.rotations, 0);
  assert.deepEqual(user.refreshTokens, []);
  assert.deepEqual(user.recentRefreshRotations, []);
  assert.deepEqual(res.clearedCookies.sort(), [
    "gb_access_token",
    "gb_refresh_token",
  ]);
});

test("internal rotation records are excluded from public user JSON", () => {
  assert.equal(User.schema.path("recentRefreshRotations").options.select, false);
  assert.equal(User.schema.path("refreshTokens").options.select, false);

  const doc = new User({
    name: "Jane Doe",
    email: "jane@example.com",
    authProvider: "local",
    role: "customer",
    passwordHash: "not-a-real-hash",
  });
  doc.refreshTokens = [
    {
      tokenHash: "a".repeat(64),
      expiresAt: futureDate(),
      createdAt: new Date(),
    },
  ];
  doc.recentRefreshRotations = [
    {
      tokenHash: "b".repeat(64),
      replacedByTokenHash: "c".repeat(64),
      rotatedAt: new Date(),
    },
  ];

  for (const serialized of [doc.toJSON(), doc.toObject(), doc.toPublicJSON()]) {
    assert.equal("refreshTokens" in serialized, false);
    assert.equal("recentRefreshRotations" in serialized, false);
    assert.equal("lastRotatedRefreshToken" in serialized, false);
    assert.equal(JSON.stringify(serialized).includes("b".repeat(64)), false);
  }
});

test("logout revokes only the presented refresh token", async () => {
  const logoutToken = signRefreshToken({ _id: USER_ID });
  const otherDeviceToken = signRefreshToken({ _id: USER_ID });
  const user = createUser({
    refreshTokens: [activeEntry(logoutToken), activeEntry(otherDeviceToken)],
  });
  createStore(user);
  const res = createRes();

  let captured = null;
  await logout(
    { cookies: { [REFRESH_TOKEN_COOKIE]: logoutToken }, headers: {} },
    res,
    (error) => {
      captured = error;
    }
  );

  assert.equal(captured, null);
  assert.equal(res.statusCode, 200);
  assert.equal(user.refreshTokens.length, 1);
  assert.equal(
    user.refreshTokens[0].tokenHash,
    hashRefreshToken(otherDeviceToken)
  );
  assert.deepEqual(res.clearedCookies.sort(), [
    "gb_access_token",
    "gb_refresh_token",
  ]);
});
