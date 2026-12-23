import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getAdminTransactions } from "../src/controllers/adminTransactionController.js";
import Order from "../src/models/Order.js";
import User from "../src/models/User.js";
import { authorizeRoles } from "../src/middleware/roleMiddleware.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => readFileSync(path.join(root, relative), "utf8");

const originals = {
  orderFind: Order.find,
  orderCountDocuments: Order.countDocuments,
  userFind: User.find,
};

let customer;
let records;
let calls;

function makeOrder(overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    orderNumber: `GB-20261222-${Math.random().toString(16).slice(2, 10).toUpperCase()}`,
    customerId: customer._id,
    totalAmount: 326.5,
    currency: "usd",
    paymentMethod: "stripe",
    paymentStatus: "paid",
    transactionId: "pi_test_existing",
    status: "confirmed",
    paidAt: new Date("2026-12-21T10:20:00.000Z"),
    refundedAt: null,
    createdAt: new Date("2026-12-21T10:00:00.000Z"),
    ...overrides,
  };
}

function matches(record, filter) {
  return Object.entries(filter).every(([key, value]) => record[key] === value);
}

function installMocks() {
  calls = { filters: [], sort: [], skip: [], limit: [], customerProjection: null };
  Order.find = (filter) => {
    calls.filters.push(filter);
    let skip = 0;
    let limit = 10;
    const query = {
      sort(value) {
        calls.sort.push(value);
        return query;
      },
      skip(value) {
        skip = value;
        calls.skip.push(value);
        return query;
      },
      limit(value) {
        limit = value;
        calls.limit.push(value);
        return query;
      },
      then(resolve, reject) {
        const rows = records.filter((record) => matches(record, filter));
        return Promise.resolve(rows.slice(skip, skip + limit)).then(resolve, reject);
      },
    };
    return query;
  };
  Order.countDocuments = async (filter) =>
    records.filter((record) => matches(record, filter)).length;
  User.find = async (filter, projection) => {
    calls.customerProjection = projection;
    return filter._id.$in.some((id) => String(id) === String(customer._id))
      ? [customer]
      : [];
  };
}

async function invokeController(query = {}) {
  let statusCode;
  let body;
  let nextError;
  const response = {
    status(value) {
      statusCode = value;
      return response;
    },
    json(value) {
      body = value;
      return response;
    },
  };
  await getAdminTransactions({ query }, response, (error) => {
    nextError = error;
  });
  return { statusCode, body, nextError };
}

test.beforeEach(() => {
  customer = {
    _id: new mongoose.Types.ObjectId(),
    name: "Customer Person",
    email: "customer@example.test",
    phone: "+8801712345678",
    passwordHash: "private-password-hash-sentinel",
    refreshTokens: [{ tokenHash: "private-refresh-hash-sentinel" }],
    passwordResetTokenHash: "private-reset-hash-sentinel",
  };
  records = [makeOrder()];
  installMocks();
});

test.afterEach(() => {
  Order.find = originals.orderFind;
  Order.countDocuments = originals.orderCountDocuments;
  User.find = originals.userFind;
});

test("transaction route is guarded by authentication and the Admin role", () => {
  const route = read("src/routes/adminTransactionRoutes.js");
  assert.match(route, /authenticate/);
  assert.match(route, /authorizeRoles\(USER_ROLES\.ADMIN\)/);

  const adminOnly = authorizeRoles("admin");
  for (const role of [undefined, "customer", "store_manager"]) {
    let status;
    let continued = false;
    const result = adminOnly(
      { user: role ? { role } : undefined },
      { status(value) { status = value; return this; }, json() {} },
      () => { continued = true; }
    );
    assert.equal(continued, false);
    assert.equal(status, role ? 403 : 401);
    assert.equal(result, undefined);
  }
  let adminContinued = false;
  adminOnly({ user: { role: "admin" } }, {}, () => { adminContinued = true; });
  assert.equal(adminContinued, true);
});

test("Admin transaction controller returns persisted payment fields and safe customer summary", async () => {
  const { statusCode, body } = await invokeController();
  const transaction = body.data.transactions[0];

  assert.equal(statusCode, 200);
  assert.equal(transaction.transactionId, "pi_test_existing");
  assert.equal(transaction.orderId, String(records[0]._id));
  assert.equal(transaction.orderNumber, records[0].orderNumber);
  assert.deepEqual(transaction.customer, {
    id: String(customer._id),
    name: "Customer Person",
    email: "customer@example.test",
  });
  assert.equal(transaction.amount, 326.5);
  assert.equal(transaction.currency, "usd");
  assert.equal(transaction.paymentMethod, "stripe");
  assert.equal(transaction.paymentStatus, "paid");
  assert.equal(transaction.paidAt, "2026-12-21T10:20:00.000Z");
  assert.equal(calls.customerProjection, "name email");
  const serialized = JSON.stringify(body);
  for (const secret of [
    "passwordHash",
    "private-password-hash-sentinel",
    "private-refresh-hash-sentinel",
    "private-reset-hash-sentinel",
    "stripeCheckoutSessionId",
    "stripeRefundId",
  ]) {
    assert.equal(serialized.includes(secret), false);
  }
});

test("payment status filter is validated and applied on the server", async () => {
  records = [
    makeOrder({ paymentStatus: "paid" }),
    makeOrder({ paymentStatus: "failed", transactionId: null, paidAt: null }),
  ];
  const { statusCode, body } = await invokeController({ paymentStatus: "failed" });

  assert.equal(statusCode, 200);
  assert.deepEqual(calls.filters, [{ paymentStatus: "failed" }]);
  assert.equal(body.data.transactions.length, 1);
  assert.equal(body.data.transactions[0].paymentStatus, "failed");
});

test("transaction listing uses server-side pagination and stable newest-first sorting", async () => {
  records = Array.from({ length: 5 }, (_, index) =>
    makeOrder({ orderNumber: `GB-20261222-0000000${index}` })
  );
  const { statusCode, body } = await invokeController({ page: "2", limit: "2" });

  assert.equal(statusCode, 200);
  assert.equal(body.data.transactions.length, 2);
  assert.deepEqual(calls.filters, [{}]);
  assert.deepEqual(calls.sort, [{ createdAt: -1, _id: -1 }]);
  assert.deepEqual(calls.skip, [2]);
  assert.deepEqual(calls.limit, [2]);
  assert.deepEqual(body.data.pagination, {
    page: 2,
    limit: 2,
    total: 5,
    totalPages: 3,
    hasNextPage: true,
    hasPreviousPage: true,
  });
});

test("COD and unpaid records retain null transaction ID, currency, and payment dates", async () => {
  records = [makeOrder({
    paymentMethod: "cod",
    paymentStatus: "unpaid",
    transactionId: null,
    currency: null,
    paidAt: null,
    refundedAt: null,
  })];
  const { statusCode, body } = await invokeController();
  const transaction = body.data.transactions[0];

  assert.equal(statusCode, 200);
  assert.equal(transaction.transactionId, null);
  assert.equal(transaction.currency, null);
  assert.equal(transaction.paidAt, null);
  assert.equal(transaction.refundedAt, null);
  assert.equal(transaction.paymentMethod, "cod");
});

test("invalid, repeated, and unexpected transaction query parameters are rejected before queries", async () => {
  for (const query of [
    { page: "0" },
    { page: "1.5" },
    { limit: "51" },
    { paymentStatus: "unknown" },
    { paymentStatus: ["paid", "failed"] },
    { populate: "customerId" },
  ]) {
    const { statusCode, nextError } = await invokeController(query);
    assert.equal(statusCode, undefined);
    assert.equal(nextError?.statusCode, 400);
  }
  assert.deepEqual(calls.filters, []);
});
