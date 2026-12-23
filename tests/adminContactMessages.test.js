import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";

import app from "../src/app.js";
import Contact from "../src/models/Contact.js";
import User from "../src/models/User.js";
import { signAccessToken } from "../src/lib/jwt.js";
import { USER_ROLES } from "../src/utils/constants.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

const originals = {
  userFindById: User.findById,
  contactFind: Contact.find,
  contactCountDocuments: Contact.countDocuments,
};

const writeCalls = [];
const originalWrites = [];
for (const method of WRITE_METHODS) {
  if (typeof Contact[method] === "function") {
    originalWrites.push({ method, fn: Contact[method] });
  }
}

test.afterEach(() => {
  User.findById = originals.userFindById;
  Contact.find = originals.contactFind;
  Contact.countDocuments = originals.contactCountDocuments;

  for (const entry of originalWrites) {
    Contact[entry.method] = entry.fn;
  }
  writeCalls.length = 0;
});

function oid() {
  return new mongoose.Types.ObjectId();
}

function makeUser(role, overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);
  return new User({
    _id: oid(),
    name: `${role} user`,
    email: `${role}-${suffix}@example.com`,
    authProvider: "local",
    role,
    isActive: true,
    assignedStoreId: null,
    ...overrides,
  });
}

function makeContactMessage(overrides = {}) {
  return {
    _id: oid(),
    name: "Ayesha Rahman",
    email: "ayesha@example.com",
    subject: "Question about delivery",
    message: "Do you deliver to Uttara on Fridays?",
    createdAt: new Date("2026-12-20T08:15:00.000Z"),
    updatedAt: new Date("2026-12-21T09:00:00.000Z"),
    __v: 4,
    ...overrides,
  };
}

function compareValues(left, right) {
  const leftValue = left instanceof Date ? left.getTime() : String(left ?? "");
  const rightValue = right instanceof Date ? right.getTime() : String(right ?? "");
  if (leftValue < rightValue) return -1;
  if (leftValue > rightValue) return 1;
  return 0;
}

function sortDocuments(documents, sort) {
  if (!sort) return [...documents];
  const entries = Object.entries(sort);
  return [...documents].sort((left, right) => {
    for (const [field, direction] of entries) {
      const comparison = compareValues(left[field], right[field]);
      if (comparison !== 0) return comparison * direction;
    }
    return 0;
  });
}

function installMocks({ authUsers = [], messages = [], failFind = false } = {}) {
  const calls = {
    find: [],
    projections: [],
    sort: [],
    skip: [],
    limit: [],
    countDocuments: [],
  };

  for (const entry of originalWrites) {
    Contact[entry.method] = async (...args) => {
      writeCalls.push({ method: entry.method, args });
      throw new Error("Unexpected Contact write");
    };
  }

  User.findById = async (id) =>
    authUsers.find((user) => String(user._id) === String(id)) ?? null;

  Contact.find = (filter = {}, projection) => {
    calls.find.push(filter);
    calls.projections.push(projection);

    if (failFind) {
      throw new Error("private database connection details");
    }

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
          let output = sortDocuments(
            messages.filter(() => Object.keys(filter).length === 0),
            sortSpec
          );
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

  Contact.countDocuments = async (filter = {}) => {
    calls.countDocuments.push(filter);
    if (failFind) {
      throw new Error("private database connection details");
    }
    return Object.keys(filter).length === 0 ? messages.length : 0;
  };

  return calls;
}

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
  return (requestPath, { token } = {}) =>
    fetch(`${baseUrl}${requestPath}`, {
      headers: token ? { Cookie: `gb_access_token=${token}` } : {},
    });
}

test("Admin contact messages route requires authentication and the active Admin role", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const customer = makeUser(USER_ROLES.CUSTOMER);
  const manager = makeUser(USER_ROLES.STORE_MANAGER);
  const inactiveAdmin = makeUser(USER_ROLES.ADMIN, { isActive: false });
  const calls = installMocks({
    authUsers: [admin, customer, manager, inactiveAdmin],
    messages: [makeContactMessage()],
  });
  const call = createHttpClient(await startTestServer(t));
  const route = "/api/admin/contact-messages";

  assert.equal((await call(route)).status, 401);
  for (const [label, user] of [
    ["customer", customer],
    ["store manager", manager],
    ["inactive admin", inactiveAdmin],
  ]) {
    assert.equal(
      (await call(route, { token: signAccessToken(user) })).status,
      403,
      label
    );
  }

  assert.equal(calls.find.length, 0);
  assert.equal(calls.countDocuments.length, 0);
  assert.equal(writeCalls.length, 0);

  const response = await call(route, { token: signAccessToken(admin) });
  assert.equal(response.status, 200);
  assert.equal(calls.find.length, 1);
  assert.equal(calls.countDocuments.length, 1);
  assert.equal(writeCalls.length, 0);
});

test("Admin contact messages fetches real records newest first with pagination and safe serialization", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const oldest = makeContactMessage({
    name: "Oldest Sender",
    email: "oldest@example.com",
    subject: "Oldest subject",
    message: "The oldest stored contact message in the database.",
    createdAt: new Date("2026-12-19T08:00:00.000Z"),
  });
  const second = makeContactMessage({
    name: "Second Sender",
    email: "second@example.com",
    subject: "Second subject",
    message: "The second stored contact message in the database.",
    createdAt: new Date("2026-12-20T08:00:00.000Z"),
  });
  const tiedLow = makeContactMessage({
    name: "Tied Low Sender",
    email: "tied-low@example.com",
    subject: "Tied low subject",
    message: "A message sharing a timestamp with a newer record.",
    createdAt: new Date("2026-12-21T08:00:00.000Z"),
  });
  const tiedHigh = makeContactMessage({
    name: "Newest Sender",
    email: "newest@example.com",
    subject: "Newest subject",
    message: "The newest stored contact message in the database.",
    createdAt: new Date("2026-12-21T08:00:00.000Z"),
  });
  [tiedLow._id, tiedHigh._id] = [oid(), oid()].sort((left, right) =>
    String(left).localeCompare(String(right))
  );

  const calls = installMocks({
    authUsers: [admin],
    messages: [oldest, second, tiedLow, tiedHigh],
  });
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);

  const firstPage = await call("/api/admin/contact-messages?page=1&limit=2", {
    token,
  });
  assert.equal(firstPage.status, 200);
  const firstBody = await firstPage.json();
  assert.equal(firstBody.success, true);
  assert.deepEqual(firstBody.data.messages, [
    {
      id: String(tiedHigh._id),
      name: tiedHigh.name,
      email: tiedHigh.email,
      subject: tiedHigh.subject,
      message: tiedHigh.message,
      createdAt: tiedHigh.createdAt.toISOString(),
    },
    {
      id: String(tiedLow._id),
      name: tiedLow.name,
      email: tiedLow.email,
      subject: tiedLow.subject,
      message: tiedLow.message,
      createdAt: tiedLow.createdAt.toISOString(),
    },
  ]);
  assert.deepEqual(firstBody.data.pagination, {
    page: 1,
    limit: 2,
    total: 4,
    totalPages: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });
  assert.doesNotMatch(JSON.stringify(firstBody), /__v|updatedAt|"_id"/);
  assert.equal(calls.projections[0], "name email subject message createdAt");
  assert.deepEqual(calls.sort[0], { createdAt: -1, _id: -1 });
  assert.equal(calls.skip[0], 0);
  assert.equal(calls.limit[0], 2);

  const secondPage = await call("/api/admin/contact-messages?page=2&limit=2", {
    token,
  });
  assert.equal(secondPage.status, 200);
  const secondBody = await secondPage.json();
  assert.deepEqual(
    secondBody.data.messages.map((message) => message.name),
    [second.name, oldest.name]
  );
  assert.deepEqual(secondBody.data.pagination, {
    page: 2,
    limit: 2,
    total: 4,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });
  assert.equal(calls.skip[1], 2);
  assert.equal(calls.limit[1], 2);

  const defaults = await call("/api/admin/contact-messages", { token });
  assert.equal(defaults.status, 200);
  const defaultBody = await defaults.json();
  assert.equal(defaultBody.data.messages.length, 4);
  assert.deepEqual(defaultBody.data.pagination, {
    page: 1,
    limit: 10,
    total: 4,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.equal(calls.skip[2], 0);
  assert.equal(calls.limit[2], 10);
  assert.equal(writeCalls.length, 0);
});

test("Admin contact messages validates pagination parameters and rejects unexpected query fields", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const calls = installMocks({
    authUsers: [admin],
    messages: [makeContactMessage()],
  });
  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(admin);
  const invalidPaths = [
    "/api/admin/contact-messages?page=0",
    "/api/admin/contact-messages?page=abc",
    "/api/admin/contact-messages?limit=0",
    "/api/admin/contact-messages?limit=51",
    "/api/admin/contact-messages?page=1&status=unread",
    "/api/admin/contact-messages?limit=10.5",
  ];

  for (const requestPath of invalidPaths) {
    const response = await call(requestPath, { token });
    assert.equal(response.status, 400, requestPath);
    const body = await response.json();
    assert.equal(body.success, false, requestPath);
  }
  assert.equal(calls.find.length, 0);
  assert.equal(calls.countDocuments.length, 0);

  const valid = await call("/api/admin/contact-messages?page=2&limit=50", {
    token,
  });
  assert.equal(valid.status, 200);
  assert.equal(calls.find.length, 1);
  assert.equal(calls.limit[0], 50);
  assert.equal(calls.skip[0], 50);
  assert.equal(writeCalls.length, 0);
});

test("Admin contact messages maps database failures to a safe 503 response", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  installMocks({
    authUsers: [admin],
    messages: [makeContactMessage()],
    failFind: true,
  });
  const call = createHttpClient(await startTestServer(t));
  const originalConsoleError = console.error;
  console.error = () => {};
  let response;
  try {
    response = await call("/api/admin/contact-messages", {
      token: signAccessToken(admin),
    });
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.success, false);
  assert.equal(body.message, "Unable to load contact messages right now.");
  assert.doesNotMatch(JSON.stringify(body), /private database|stack/i);
  assert.equal(writeCalls.length, 0);
});

test("Admin contact messages route is admin-only, read-only, and does not alter public contact submission", () => {
  const route = readFileSync(
    path.join(root, "src/routes/adminContactMessagesRoutes.js"),
    "utf8"
  );
  const controller = readFileSync(
    path.join(root, "src/controllers/adminContactMessagesController.js"),
    "utf8"
  );
  const publicRoute = readFileSync(
    path.join(root, "src/routes/contactRoutes.js"),
    "utf8"
  );
  const appSource = readFileSync(path.join(root, "src/app.js"), "utf8");

  assert.match(route, /router\.get\(/);
  assert.match(route, /authenticate/);
  assert.match(route, /authorizeRoles\(USER_ROLES\.ADMIN\)/);
  assert.match(route, /getAdminContactMessages/);
  assert.doesNotMatch(route, /router\.(post|put|patch|delete)\(/);

  assert.match(controller, /Contact\.find\(\{\}, CONTACT_PROJECTION\)/);
  assert.match(controller, /\.sort\(\{ createdAt: -1, _id: -1 \}\)/);
  assert.match(controller, /\.skip\(\(page - 1\) \* limit\)/);
  assert.match(controller, /\.limit\(limit\)/);
  assert.match(controller, /Contact\.countDocuments\(\{\}\)/);
  assert.doesNotMatch(
    controller,
    /\.(create|insertMany|updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate|findOneAndReplace|findOneAndDelete|findByIdAndDelete|replaceOne|deleteOne|deleteMany|bulkWrite)\(/
  );

  assert.match(appSource, /app\.use\("\/api\/admin\/contact-messages", adminContactMessagesRoutes\)/);

  assert.match(publicRoute, /router\.post\("\/", contactLimiter, createContact\)/);
  assert.doesNotMatch(publicRoute, /authenticate|authorizeRoles/);
  assert.equal(
    (publicRoute.match(/router\.(get|post|put|patch|delete)\(/g) || []).length,
    1
  );
});
