import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import Order from "../src/models/Order.js";
import Product from "../src/models/Product.js";
import Store from "../src/models/Store.js";
import User from "../src/models/User.js";
import { getStoreManagerDashboardStats } from "../src/controllers/storeManagerDashboardController.js";
import { updateMyProfile } from "../src/controllers/authController.js";
import { authorizeRoles } from "../src/middleware/roleMiddleware.js";
import { USER_ROLES } from "../src/utils/constants.js";

const originals = {
  storeFindOne: Store.findOne,
  productAggregate: Product.aggregate,
  orderAggregate: Order.aggregate,
  userFindById: User.findById,
};

test.afterEach(() => {
  Store.findOne = originals.storeFindOne;
  Product.aggregate = originals.productAggregate;
  Order.aggregate = originals.orderAggregate;
  User.findById = originals.userFindById;
});

function oid() {
  return new mongoose.Types.ObjectId();
}

async function invoke(req) {
  let response;
  let error;
  const res = {
    status(code) { this.statusCode = code; return this; },
    json(body) { response = { status: this.statusCode, body }; return response; },
  };
  await getStoreManagerDashboardStats(req, res, (nextError) => { error = nextError; });
  return { response, error };
}

test("manager dashboard aggregates all required statistics for only the assigned store", async () => {
  const managerId = oid();
  const storeId = oid();
  let storeFilter;
  let productPipeline;
  let orderPipeline;
  Store.findOne = async (filter) => { storeFilter = filter; return { _id: storeId, managerId }; };
  Product.aggregate = async (pipeline) => {
    productPipeline = pipeline;
    return [{ totalProducts: 12, availableProducts: 6, lowStockProducts: 3, outOfStockProducts: 2 }];
  };
  Order.aggregate = async (pipeline) => {
    orderPipeline = pipeline;
    return [{ totalOrders: 21, pendingOrders: 4, completedOrders: 9, totalSalesMinor: 120045, successfulOrderCount: 8 }];
  };

  const { response, error } = await invoke({
    user: { id: String(managerId), assignedStoreId: String(storeId) },
    query: { storeId: String(oid()) },
  });

  assert.equal(error, undefined);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data, {
    products: { total: 12, available: 6, lowStock: 3, outOfStock: 2, lowStockThreshold: 5 },
    orders: { total: 21, pending: 4, completed: 9 },
    sales: { total: 1200.45, successfulOrderCount: 8 },
  });
  assert.equal(String(storeFilter._id), String(storeId));
  assert.equal(String(storeFilter.managerId), String(managerId));
  assert.equal(String(productPipeline[0].$match.storeId), String(storeId));
  assert.equal(String(orderPipeline[0].$match.storeId), String(storeId));
  const productGroup = productPipeline[1].$group;
  assert.deepEqual(productGroup.lowStockProducts.$sum.$cond[0].$and[1], { $gte: ["$stock", 1] });
  assert.deepEqual(productGroup.lowStockProducts.$sum.$cond[0].$and[2], { $lte: ["$stock", 5] });
  const salesConditions = orderPipeline[1].$group.totalSalesMinor.$sum.$cond[0].$and;
  assert.deepEqual(salesConditions[0], { $eq: ["$status", "delivered"] });
  assert.deepEqual(salesConditions[1], { $eq: ["$paymentStatus", "paid"] });
});

test("missing, invalid, or mismatched store assignment is denied without aggregating", async () => {
  let aggregateCalls = 0;
  Store.findOne = async () => null;
  Product.aggregate = async () => { aggregateCalls += 1; return []; };
  Order.aggregate = async () => { aggregateCalls += 1; return []; };

  const missing = await invoke({ user: { id: String(oid()), assignedStoreId: null } });
  assert.equal(missing.error?.statusCode, 403);
  const mismatch = await invoke({ user: { id: String(oid()), assignedStoreId: String(oid()) } });
  assert.equal(mismatch.error?.statusCode, 403);
  const invalid = await invoke({ user: { id: String(oid()), assignedStoreId: "invalid" } });
  assert.equal(invalid.error?.statusCode, 403);
  assert.equal(aggregateCalls, 0);
});

test("empty aggregation results return zero-valued statistics", async () => {
  const managerId = oid();
  const storeId = oid();
  Store.findOne = async () => ({ _id: storeId, managerId });
  Product.aggregate = async () => [];
  Order.aggregate = async () => [];
  const { response } = await invoke({ user: { id: String(managerId), assignedStoreId: String(storeId) } });
  assert.deepEqual(response.body.data, {
    products: { total: 0, available: 0, lowStock: 0, outOfStock: 0, lowStockThreshold: 5 },
    orders: { total: 0, pending: 0, completed: 0 },
    sales: { total: 0, successfulOrderCount: 0 },
  });
});

test("manager dashboard route is authenticated and rejects customer and admin roles", async () => {
  const fs = await import("node:fs/promises");
  const source = await fs.readFile(new URL("../src/routes/orderRoutes.js", import.meta.url), "utf8");
  assert.match(source, /router\.get\("\/store\/dashboard-stats", \.\.\.managerOnly, getStoreManagerDashboardStats\)/);
  const middleware = authorizeRoles(USER_ROLES.STORE_MANAGER);
  for (const role of [USER_ROLES.CUSTOMER, USER_ROLES.ADMIN]) {
    let status;
    const result = middleware({ user: { id: String(oid()), role } }, { status(code) { status = code; return this; }, json() {} }, () => assert.fail("role must be rejected"));
    assert.equal(status, 403);
    assert.equal(result, undefined);
  }
});

test("manager personal profile validates permitted fields and uses authenticated identity", async () => {
  const managerId = oid();
  let lookupId;
  let saved = false;
  const manager = {
    _id: managerId,
    name: "Manager",
    email: "manager@example.test",
    avatarUrl: null,
    phone: null,
    role: USER_ROLES.STORE_MANAGER,
    isActive: true,
    async save() { saved = true; },
    toPublicJSON() {
      return { id: String(this._id), name: this.name, email: this.email, avatarUrl: this.avatarUrl, phone: this.phone, role: this.role };
    },
  };
  User.findById = async (id) => { lookupId = String(id); return manager; };
  let response;
  let error;
  const res = { status(code) { this.statusCode = code; return this; }, json(body) { response = { status: this.statusCode, body }; } };
  await updateMyProfile({ user: { id: String(managerId) }, body: { name: "  New Manager  ", avatarUrl: "https://images.example.test/manager.png", phone: "+8801712345678", userId: String(oid()) } }, res, (value) => { error = value; });
  assert.equal(error?.statusCode, 400, "unexpected ownership field must be rejected");
  assert.equal(saved, false);

  error = undefined;
  await updateMyProfile({ user: { id: String(managerId) }, body: { name: "  New Manager  ", avatarUrl: "https://images.example.test/manager.png", phone: "+8801712345678" } }, res, (value) => { error = value; });
  assert.equal(error, undefined);
  assert.equal(response.status, 200);
  assert.equal(lookupId, String(managerId));
  assert.equal(manager.name, "New Manager");
  assert.equal(manager.phone, "+8801712345678");
  assert.equal(saved, true);
  assert.equal("passwordHash" in response.body.data.user, false);
});
