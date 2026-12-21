import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import app from "../src/app.js";
import Store from "../src/models/Store.js";
import User from "../src/models/User.js";
import {
  createStore,
  deactivateStore,
  getMyStore,
  getStoreById,
  listStores,
  updateMyStore,
  updateStore,
} from "../src/controllers/storeController.js";
import { signAccessToken } from "../src/lib/jwt.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const originals = {
  storeFind: Store.find,
  storeFindById: Store.findById,
  storeFindOne: Store.findOne,
  storeFindOneAndUpdate: Store.findOneAndUpdate,
  storeSave: Store.prototype.save,
  storeDeleteOne: Store.deleteOne,
  userFindById: User.findById,
  userUpdateOne: User.updateOne,
};

test.afterEach(() => {
  Store.find = originals.storeFind;
  Store.findById = originals.storeFindById;
  Store.findOne = originals.storeFindOne;
  Store.findOneAndUpdate = originals.storeFindOneAndUpdate;
  Store.prototype.save = originals.storeSave;
  Store.deleteOne = originals.storeDeleteOne;
  User.findById = originals.userFindById;
  User.updateOne = originals.userUpdateOne;
});

function oid() {
  return new mongoose.Types.ObjectId();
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

function makeStoreDoc(overrides = {}) {
  return new Store({
    ...validStoreBody(),
    managerId: oid(),
    ...overrides,
  });
}

function makeManager(overrides = {}) {
  return {
    _id: oid(),
    role: "store_manager",
    isActive: true,
    assignedStoreId: null,
    ...overrides,
  };
}

function makeUserDoc(role, overrides = {}) {
  return new User({
    _id: oid(),
    name: "Test User",
    email: `${role}-${Math.random().toString(36).slice(2)}@example.com`,
    authProvider: "local",
    role,
    isActive: true,
    assignedStoreId: null,
    ...overrides,
  });
}

function createRes() {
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

async function invoke(handler, req) {
  const res = createRes();
  let nextError;
  await handler(req, res, (error) => {
    nextError = error;
  });
  return { res, nextError };
}

// ---------------------------------------------------------------------------
// Store model
// ---------------------------------------------------------------------------

test("Store schema enforces unique slug and manager, timestamps, and lookup indexes", () => {
  assert.equal(Store.schema.path("slug").options.unique, true);
  assert.equal(Store.schema.path("managerId").options.unique, true);
  assert.equal(Store.schema.path("managerId").options.ref, "User");
  assert.equal(Store.schema.path("managerId").options.required[0], true);
  assert.equal(Store.schema.options.timestamps, true);

  const indexes = Store.schema.indexes();
  assert.ok(
    indexes.some(
      ([keys]) => keys.isActive === 1 && keys.createdAt === -1
    ),
    "expected an isActive + createdAt index"
  );
});

test("Store model generates a slug, normalizes email, and defaults activation", async () => {
  const doc = new Store({
    name: "Nayan's Fresh Market",
    description: "Fresh local produce and pantry staples.",
    address: "12 Market Road, Dhaka",
    phone: "+8801712345678",
    email: "Store@Example.com",
    managerId: oid(),
  });

  await doc.validate();

  assert.equal(doc.slug, "nayan-s-fresh-market");
  assert.equal(doc.email, "store@example.com");
  assert.equal(doc.isActive, true);
  assert.equal(doc.logo, null);
  assert.equal(doc.banner, null);
});

test("Store model requires all mandatory fields", async () => {
  const error = await new Store({}).validate().catch((err) => err);
  assert.ok(error, "empty store should fail validation");

  for (const path of [
    "name",
    "slug",
    "description",
    "address",
    "phone",
    "email",
    "managerId",
  ]) {
    assert.ok(error.errors[path], `expected validation error for ${path}`);
  }
});

test("Store model rejects invalid field formats and lengths", async () => {
  const error = await new Store({
    name: "A",
    slug: "Invalid Slug",
    description: "short",
    logo: "javascript:alert(1)",
    banner: "ftp://example.com/banner.jpg",
    address: "x",
    phone: "abc",
    email: "not-an-email",
    managerId: oid(),
  })
    .validate()
    .catch((err) => err);

  assert.ok(error);
  for (const path of [
    "name",
    "slug",
    "description",
    "logo",
    "banner",
    "address",
    "phone",
    "email",
  ]) {
    assert.ok(error.errors[path], `expected validation error for ${path}`);
  }
});

test("Store model accepts clearing logo and banner to null", async () => {
  const doc = makeStoreDoc({ logo: null, banner: null });
  await doc.validate();
  assert.equal(doc.logo, null);
  assert.equal(doc.banner, null);
});

// ---------------------------------------------------------------------------
// Public reads
// ---------------------------------------------------------------------------

test("public listing filters to active stores newest first", async () => {
  const active = makeStoreDoc({ name: "Active Store", slug: "active-store" });
  const inactive = makeStoreDoc({
    name: "Inactive Store",
    slug: "inactive-store",
    isActive: false,
  });

  let capturedFilter = null;
  let capturedSort = null;

  Store.find = (filter) => ({
    sort: async (sort) => {
      capturedFilter = filter;
      capturedSort = sort;
      return [active, inactive].filter(
        (store) => store.isActive === filter.isActive
      );
    },
  });

  const { res, nextError } = await invoke(listStores, {});

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(capturedFilter, { isActive: true });
  assert.deepEqual(capturedSort, { createdAt: -1 });
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.stores.length, 1);
  assert.equal(res.body.data.stores[0].id, String(active._id));
  assert.equal(res.body.data.stores[0].slug, "active-store");
});

test("public store details return active stores and hide inactive or missing stores", async () => {
  const active = makeStoreDoc();
  const inactive = makeStoreDoc({ isActive: false });

  Store.findById = async (id) => {
    if (String(id) === String(active._id)) return active;
    if (String(id) === String(inactive._id)) return inactive;
    return null;
  };

  const found = await invoke(getStoreById, { params: { id: String(active._id) } });
  assert.equal(found.nextError, undefined);
  assert.equal(found.res.statusCode, 200);
  assert.equal(found.res.body.data.store.id, String(active._id));

  const hidden = await invoke(getStoreById, {
    params: { id: String(inactive._id) },
  });
  assert.ok(hidden.nextError);
  assert.equal(hidden.nextError.statusCode, 404);

  const missing = await invoke(getStoreById, { params: { id: String(oid()) } });
  assert.equal(missing.nextError.statusCode, 404);
});

test("public store details reject malformed ids before querying the database", async () => {
  let queried = false;
  Store.findById = async () => {
    queried = true;
    return null;
  };

  const { nextError } = await invoke(getStoreById, {
    params: { id: "not-an-object-id" },
  });

  assert.ok(nextError);
  assert.equal(nextError.statusCode, 400);
  assert.equal(queried, false);
});

// ---------------------------------------------------------------------------
// Manager reads / updates
// ---------------------------------------------------------------------------

test("getMyStore returns only the manager's own assigned store", async () => {
  const manager = makeManager();
  const store = makeStoreDoc({ managerId: manager._id });

  Store.findById = async () => store;

  const success = await invoke(getMyStore, {
    user: { id: String(manager._id), assignedStoreId: String(store._id) },
    storeId: String(store._id),
  });

  assert.equal(success.nextError, undefined);
  assert.equal(success.res.statusCode, 200);
  assert.equal(success.res.body.data.store.id, String(store._id));

  const unassigned = await invoke(getMyStore, {
    user: { id: String(manager._id), assignedStoreId: null },
  });
  assert.equal(unassigned.nextError.statusCode, 403);

  const otherManager = await invoke(getMyStore, {
    user: { id: String(oid()), assignedStoreId: String(store._id) },
    storeId: String(store._id),
  });
  assert.equal(otherManager.nextError.statusCode, 403);

  Store.findById = async () => null;
  const missing = await invoke(getMyStore, {
    user: { id: String(manager._id), assignedStoreId: String(store._id) },
    storeId: String(store._id),
  });
  assert.equal(missing.nextError.statusCode, 404);
});

test("manager can update profile fields on their own store", async () => {
  const managerId = oid();
  const store = makeStoreDoc({ managerId });
  const saved = [];

  Store.findById = async () => store;
  Store.prototype.save = async function () {
    saved.push(this);
    return this;
  };

  const { res, nextError } = await invoke(updateMyStore, {
    user: { id: String(managerId), assignedStoreId: String(store._id) },
    storeId: String(store._id),
    body: {
      name: "Updated Neighbourhood Store",
      phone: "+8801812345678",
      description: "Updated description for the neighbourhood store.",
    },
  });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(saved.length, 1);
  assert.equal(store.name, "Updated Neighbourhood Store");
  assert.equal(store.phone, "+8801812345678");
  assert.equal(res.body.data.store.name, "Updated Neighbourhood Store");
});

test("manager cannot modify privileged fields through the my-store endpoint", async () => {
  const forbidden = [
    ["managerId", String(oid())],
    ["isActive", false],
    ["slug", "hijacked-slug"],
    ["role", "admin"],
    ["assignedStoreId", String(oid())],
    ["_id", String(oid())],
    ["id", String(oid())],
    ["createdAt", new Date().toISOString()],
    ["updatedAt", new Date().toISOString()],
  ];

  for (const [field, value] of forbidden) {
    const managerId = oid();
    const store = makeStoreDoc({ managerId });
    let saved = false;

    Store.findById = async () => store;
    Store.prototype.save = async function () {
      saved = true;
      return this;
    };

    const { nextError } = await invoke(updateMyStore, {
      user: { id: String(managerId), assignedStoreId: String(store._id) },
      storeId: String(store._id),
      body: { name: "Legitimate Name", [field]: value },
    });

    assert.ok(nextError, `expected rejection for ${field}`);
    assert.equal(nextError.statusCode, 403, `expected 403 for ${field}`);
    assert.equal(saved, false, `store must not be saved for ${field}`);
  }
});

test("manager update rejects wrong store, empty payloads, and invalid values", async () => {
  const managerId = oid();
  const store = makeStoreDoc({ managerId });
  let saved = false;

  Store.findById = async () => store;
  Store.prototype.save = async function () {
    saved = true;
    return this;
  };

  const otherManager = await invoke(updateMyStore, {
    user: { id: String(oid()), assignedStoreId: String(store._id) },
    storeId: String(store._id),
    body: { name: "Not Allowed Name" },
  });
  assert.equal(otherManager.nextError.statusCode, 403);

  const empty = await invoke(updateMyStore, {
    user: { id: String(managerId), assignedStoreId: String(store._id) },
    storeId: String(store._id),
    body: { unknownField: "value" },
  });
  assert.equal(empty.nextError.statusCode, 400);

  const invalid = await invoke(updateMyStore, {
    user: { id: String(managerId), assignedStoreId: String(store._id) },
    storeId: String(store._id),
    body: { email: "not-an-email" },
  });
  assert.equal(invalid.nextError.statusCode, 400);
  assert.equal(saved, false);
});

// ---------------------------------------------------------------------------
// Admin creation
// ---------------------------------------------------------------------------

test("admin creates a store and synchronizes the manager assignment", async () => {
  const managerId = oid();
  const manager = makeManager({ _id: managerId });
  const state = { saved: [], findOneFilter: null, claim: null };

  User.findById = async (id) =>
    String(id) === String(managerId) ? manager : null;
  Store.findOne = async (filter) => {
    state.findOneFilter = filter;
    return null;
  };
  Store.prototype.save = async function () {
    state.saved.push(this);
    return this;
  };
  Store.deleteOne = async () => {
    throw new Error("rollback must not run on success");
  };
  User.updateOne = async (filter, update) => {
    state.claim = { filter, update };
    return { matchedCount: 1, modifiedCount: 1 };
  };

  const body = {
    ...validStoreBody({
      name: "Green Basket Fresh",
      email: "Store@Example.com",
    }),
    managerId: String(managerId),
    // Untrusted privileged fields must be ignored on create.
    isActive: false,
    role: "admin",
    assignedStoreId: String(oid()),
  };

  const { res, nextError } = await invoke(createStore, { body });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 201);
  assert.equal(state.saved.length, 1);
  assert.equal(state.saved[0].isActive, true);
  assert.equal(state.saved[0].role, undefined);
  assert.equal(state.saved[0].assignedStoreId, undefined);
  assert.equal(state.saved[0].email, "store@example.com");
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.store.managerId, String(managerId));
  assert.equal(res.body.data.store.isActive, true);
  assert.equal(res.body.data.store.email, "store@example.com");

  assert.deepEqual(state.findOneFilter, { managerId: String(managerId) });
  assert.deepEqual(state.claim.filter, {
    _id: String(managerId),
    role: "store_manager",
    isActive: true,
    assignedStoreId: null,
  });
  assert.deepEqual(state.claim.update, {
    $set: { assignedStoreId: state.saved[0]._id },
  });
});

test("admin create rejects missing or malformed managerId", async () => {
  let userQueried = false;
  User.findById = async () => {
    userQueried = true;
    return null;
  };
  Store.prototype.save = async function () {
    throw new Error("store must not be saved");
  };

  for (const managerId of [undefined, "", "not-an-object-id", 123, null]) {
    const body = validStoreBody();
    if (managerId !== undefined) body.managerId = managerId;

    const { nextError } = await invoke(createStore, { body });
    assert.ok(nextError);
    assert.equal(nextError.statusCode, 400);
  }

  assert.equal(userQueried, false);
});

test("admin create rejects managers that are missing, non-managers, or inactive", async () => {
  const cases = [
    { label: "missing account", manager: null },
    {
      label: "customer role",
      manager: makeManager({ role: "customer" }),
    },
    {
      label: "admin role",
      manager: makeManager({ role: "admin" }),
    },
    {
      label: "inactive manager",
      manager: makeManager({ isActive: false }),
    },
  ];

  for (const { label, manager } of cases) {
    const managerId = manager ? manager._id : oid();
    let storeQueried = false;
    let saved = false;

    User.findById = async () => manager;
    Store.findOne = async () => {
      storeQueried = true;
      return null;
    };
    Store.prototype.save = async function () {
      saved = true;
      return this;
    };

    const { nextError } = await invoke(createStore, {
      body: { ...validStoreBody(), managerId: String(managerId) },
    });

    assert.ok(nextError, `expected error for ${label}`);
    assert.equal(nextError.statusCode, 400, `expected 400 for ${label}`);
    assert.equal(storeQueried, false, `store lookup must not run for ${label}`);
    assert.equal(saved, false, `store must not be saved for ${label}`);
  }
});

test("admin create rejects a manager who already owns a store", async () => {
  const manager = makeManager({ assignedStoreId: oid() });
  let findOneCalled = false;

  User.findById = async () => manager;
  Store.findOne = async () => {
    findOneCalled = true;
    return null;
  };
  Store.prototype.save = async function () {
    throw new Error("store must not be saved");
  };

  const { nextError } = await invoke(createStore, {
    body: { ...validStoreBody(), managerId: String(manager._id) },
  });

  assert.equal(nextError.statusCode, 409);
  assert.equal(findOneCalled, false);
});

test("admin create rejects when a store already references the manager", async () => {
  const manager = makeManager();
  let saved = false;

  User.findById = async () => manager;
  Store.findOne = async (filter) => {
    assert.deepEqual(filter, { managerId: String(manager._id) });
    return makeStoreDoc({ managerId: manager._id });
  };
  Store.prototype.save = async function () {
    saved = true;
    return this;
  };

  const { nextError } = await invoke(createStore, {
    body: { ...validStoreBody(), managerId: String(manager._id) },
  });

  assert.equal(nextError.statusCode, 409);
  assert.equal(saved, false);
});

test("admin create rejects invalid store data before touching managers", async () => {
  const manager = makeManager();
  let userQueried = false;
  let findOneCalled = false;
  let saved = false;

  User.findById = async () => {
    userQueried = true;
    return manager;
  };
  Store.findOne = async () => {
    findOneCalled = true;
    return null;
  };
  Store.prototype.save = async function () {
    saved = true;
    return this;
  };

  const { nextError } = await invoke(createStore, {
    body: {
      ...validStoreBody({ email: "not-an-email" }),
      managerId: String(manager._id),
    },
  });

  assert.equal(nextError.statusCode, 400);
  assert.equal(userQueried, false);
  assert.equal(findOneCalled, false);
  assert.equal(saved, false);
});

test("admin create rolls back the new store if the manager claim fails", async () => {
  const manager = makeManager();
  let createdId = null;
  const deletions = [];

  User.findById = async () => manager;
  Store.findOne = async () => null;
  Store.prototype.save = async function () {
    createdId = this._id;
    return this;
  };
  Store.deleteOne = async (filter) => {
    deletions.push(filter);
    return { deletedCount: 1 };
  };
  User.updateOne = async () => ({ matchedCount: 0, modifiedCount: 0 });

  const { nextError } = await invoke(createStore, {
    body: { ...validStoreBody(), managerId: String(manager._id) },
  });

  assert.equal(nextError.statusCode, 409);
  assert.equal(deletions.length, 1);
  assert.deepEqual(deletions[0], { _id: createdId });
});

test("admin create reports duplicate slug conflicts as 409", async () => {
  const manager = makeManager();

  User.findById = async () => manager;
  Store.findOne = async () => null;
  Store.prototype.save = async function () {
    const error = new Error("E11000 duplicate key error");
    error.code = 11000;
    error.keyPattern = { slug: 1 };
    throw error;
  };

  const { nextError } = await invoke(createStore, {
    body: { ...validStoreBody(), managerId: String(manager._id) },
  });

  assert.equal(nextError.statusCode, 409);
  assert.match(nextError.message, /slug/i);
});

// ---------------------------------------------------------------------------
// Admin updates and manager reassignment
// ---------------------------------------------------------------------------

test("admin updates basic store fields", async () => {
  const store = makeStoreDoc();
  const saved = [];

  Store.findById = async () => store;
  Store.prototype.save = async function () {
    saved.push(this);
    return this;
  };

  const { res, nextError } = await invoke(updateStore, {
    params: { id: String(store._id) },
    body: {
      name: "Green Basket Flagship",
      phone: "+8801912345678",
      isActive: false,
    },
  });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(saved.length, 1);
  assert.equal(store.name, "Green Basket Flagship");
  assert.equal(store.isActive, false);
  assert.equal(res.body.data.store.name, "Green Basket Flagship");
});

test("admin reassignment synchronizes both new and previous managers", async () => {
  const previousManagerId = oid();
  const previousManager = makeManager({
    _id: previousManagerId,
    assignedStoreId: null,
  });
  const nextManager = makeManager();
  const store = makeStoreDoc({ managerId: previousManagerId });
  previousManager.assignedStoreId = store._id;
  const userUpdates = [];
  let atomicStoreUpdate;

  Store.findById = async () => store;
  Store.findOneAndUpdate = async (filter, update, options) => {
    atomicStoreUpdate = { filter, update, options };
    Object.assign(store, update.$set);
    return store;
  };
  User.findById = async (id) => {
    if (String(id) === String(nextManager._id)) return nextManager;
    if (String(id) === String(previousManager._id)) return previousManager;
    return null;
  };
  User.updateOne = async (filter, update) => {
    userUpdates.push({ filter, update });
    const user = [previousManager, nextManager].find(
      (entry) =>
        String(entry._id) === String(filter._id) &&
        (!filter.role || entry.role === filter.role) &&
        (filter.assignedStoreId === undefined ||
          String(entry.assignedStoreId ?? "") ===
            String(filter.assignedStoreId ?? ""))
    );
    if (!user) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(user, update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  };

  const { res, nextError } = await invoke(updateStore, {
    params: { id: String(store._id) },
    body: { managerId: String(nextManager._id) },
  });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(previousManager.assignedStoreId, null);
  assert.equal(String(nextManager.assignedStoreId), String(store._id));
  assert.equal(String(store.managerId), String(nextManager._id));
  assert.equal(res.body.data.store.managerId, String(nextManager._id));
  assert.deepEqual(atomicStoreUpdate.filter, {
    _id: String(store._id),
    managerId: String(previousManagerId),
  });
  assert.equal(
    String(atomicStoreUpdate.update.$set.managerId),
    String(nextManager._id)
  );
  assert.deepEqual(atomicStoreUpdate.options, {
    new: true,
    runValidators: true,
  });

  assert.equal(userUpdates.length, 2);

  assert.deepEqual(userUpdates[0], {
    filter: {
      _id: String(nextManager._id),
      role: "store_manager",
      isActive: true,
      assignedStoreId: null,
    },
    update: { $set: { assignedStoreId: store._id } },
  });

  assert.deepEqual(userUpdates[1], {
    filter: {
      _id: String(previousManagerId),
      role: "store_manager",
      assignedStoreId: store._id,
    },
    update: { $set: { assignedStoreId: null } },
  });
});

test("admin reassignment rejects managers already assigned, wrong role, or inactive", async () => {
  const cases = [
    {
      label: "already assigned to another store",
      manager: makeManager({ assignedStoreId: oid() }),
      expectedStatus: 409,
    },
    {
      label: "non-manager role",
      manager: makeManager({ role: "customer" }),
      expectedStatus: 400,
    },
    {
      label: "inactive manager",
      manager: makeManager({ isActive: false }),
      expectedStatus: 400,
    },
    {
      label: "missing account",
      manager: null,
      expectedStatus: 400,
    },
  ];

  for (const { label, manager, expectedStatus } of cases) {
    const store = makeStoreDoc();
    const previousManagerId = String(store.managerId);
    const nextManagerId = manager ? manager._id : oid();
    let saved = false;
    let userUpdated = false;

    Store.findById = async () => store;
    Store.prototype.save = async function () {
      saved = true;
      return this;
    };
    User.findById = async () => manager;
    User.updateOne = async () => {
      userUpdated = true;
      return { matchedCount: 1, modifiedCount: 1 };
    };

    const { nextError } = await invoke(updateStore, {
      params: { id: String(store._id) },
      body: { managerId: String(nextManagerId) },
    });

    assert.ok(nextError, `expected error for ${label}`);
    assert.equal(
      nextError.statusCode,
      expectedStatus,
      `unexpected status for ${label}`
    );
    assert.equal(saved, false, `store must not save for ${label}`);
    assert.equal(userUpdated, false, `user must not update for ${label}`);
    assert.equal(String(store.managerId), previousManagerId);
  }
});

test("admin update rejects invalid ids, missing stores, empty payloads, and non-boolean isActive", async () => {
  let storeQueried = false;
  Store.findById = async () => {
    storeQueried = true;
    return null;
  };

  const badId = await invoke(updateStore, {
    params: { id: "bad-id" },
    body: { name: "Valid Name" },
  });
  assert.equal(badId.nextError.statusCode, 400);
  assert.equal(storeQueried, false);

  const empty = await invoke(updateStore, {
    params: { id: String(oid()) },
    body: { unrelated: true },
  });
  assert.equal(empty.nextError.statusCode, 400);

  const badType = await invoke(updateStore, {
    params: { id: String(oid()) },
    body: { isActive: "false" },
  });
  assert.equal(badType.nextError.statusCode, 400);

  Store.findById = async () => null;
  const missing = await invoke(updateStore, {
    params: { id: String(oid()) },
    body: { name: "Valid Name" },
  });
  assert.equal(missing.nextError.statusCode, 404);
});

test("admin reactivation requires a valid active manager", async () => {
  const inactiveStore = makeStoreDoc({ isActive: false });
  const managerId = inactiveStore.managerId;
  let saved = false;

  Store.findById = async () => inactiveStore;
  Store.prototype.save = async function () {
    saved = true;
    return this;
  };

  User.findById = async () =>
    makeManager({ _id: managerId, assignedStoreId: inactiveStore._id });
  const success = await invoke(updateStore, {
    params: { id: String(inactiveStore._id) },
    body: { isActive: true },
  });
  assert.equal(success.nextError, undefined);
  assert.equal(success.res.statusCode, 200);
  assert.equal(saved, true);
  assert.equal(inactiveStore.isActive, true);

  const inactiveStoreAgain = makeStoreDoc({ isActive: false });
  Store.findById = async () => inactiveStoreAgain;
  saved = false;
  User.findById = async () =>
    makeManager({
      _id: inactiveStoreAgain.managerId,
      isActive: false,
      assignedStoreId: inactiveStoreAgain._id,
    });

  const rejected = await invoke(updateStore, {
    params: { id: String(inactiveStoreAgain._id) },
    body: { isActive: true },
  });
  assert.equal(rejected.nextError.statusCode, 400);
  assert.equal(saved, false);
  assert.equal(inactiveStoreAgain.isActive, false);
});

test("admin update restores both manager assignments when the Store write fails", async () => {
  const previousManagerId = oid();
  const nextManager = makeManager();
  const store = makeStoreDoc({ managerId: previousManagerId });
  const previousManager = makeManager({
    _id: previousManagerId,
    assignedStoreId: store._id,
  });
  const persistedStore = makeStoreDoc({
    _id: store._id,
    managerId: previousManagerId,
  });
  const userUpdates = [];
  let storeLookupCount = 0;

  Store.findById = async () => {
    storeLookupCount += 1;
    return storeLookupCount === 1 ? store : persistedStore;
  };
  Store.findOneAndUpdate = async () => {
    throw new Error("write failure");
  };
  User.findById = async (id) => {
    if (String(id) === String(nextManager._id)) return nextManager;
    if (String(id) === String(previousManager._id)) return previousManager;
    return null;
  };
  User.updateOne = async (filter, update) => {
    userUpdates.push({ filter, update });
    const user = [previousManager, nextManager].find(
      (entry) =>
        String(entry._id) === String(filter._id) &&
        entry.role === filter.role &&
        String(entry.assignedStoreId ?? "") ===
          String(filter.assignedStoreId ?? "")
    );
    if (!user) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(user, update.$set);
    return { matchedCount: 1, modifiedCount: 1 };
  };

  const { nextError } = await invoke(updateStore, {
    params: { id: String(store._id) },
    body: { managerId: String(nextManager._id) },
  });

  assert.equal(nextError.statusCode, 500);
  assert.doesNotMatch(nextError.message, /write failure/);
  assert.equal(userUpdates.length, 4);
  assert.deepEqual(userUpdates[2], {
    filter: {
      _id: String(previousManager._id),
      role: "store_manager",
      assignedStoreId: null,
    },
    update: { $set: { assignedStoreId: String(store._id) } },
  });
  assert.deepEqual(userUpdates[3], {
    filter: {
      _id: String(nextManager._id),
      role: "store_manager",
      assignedStoreId: String(store._id),
    },
    update: { $set: { assignedStoreId: null } },
  });
  assert.equal(String(previousManager.assignedStoreId), String(store._id));
  assert.equal(nextManager.assignedStoreId, null);
  assert.equal(String(persistedStore.managerId), String(previousManager._id));
});

test("admin update rejects invalid profile data before saving", async () => {
  const store = makeStoreDoc();
  let saved = false;
  Store.findById = async () => store;
  Store.prototype.save = async function () {
    saved = true;
    return this;
  };

  const { nextError } = await invoke(updateStore, {
    params: { id: String(store._id) },
    body: { email: "not-an-email" },
  });

  assert.equal(nextError.statusCode, 400);
  assert.equal(saved, false);
});

// ---------------------------------------------------------------------------
// Deactivation
// ---------------------------------------------------------------------------

test("admin deactivation is soft: document and manager reference remain", async () => {
  const managerId = oid();
  const store = makeStoreDoc({ managerId });
  const saved = [];
  let hardDeleted = false;

  Store.findById = async () => store;
  Store.prototype.save = async function () {
    saved.push(this);
    return this;
  };
  Store.deleteOne = async () => {
    hardDeleted = true;
    return { deletedCount: 1 };
  };
  User.updateOne = async () => {
    throw new Error("deactivation must not touch the user");
  };

  const { res, nextError } = await invoke(deactivateStore, {
    params: { id: String(store._id) },
  });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.message, "Store deactivated successfully.");
  assert.equal(res.body.data.store.isActive, false);
  assert.equal(store.isActive, false);
  assert.equal(String(store.managerId), String(managerId));
  assert.equal(saved.length, 1);
  assert.equal(hardDeleted, false);
});

test("deactivating an already inactive store is idempotent, and invalid ids return 404 or 400", async () => {
  const inactive = makeStoreDoc({ isActive: false });
  let saved = false;

  Store.findById = async () => inactive;
  Store.prototype.save = async function () {
    saved = true;
    return this;
  };

  const already = await invoke(deactivateStore, {
    params: { id: String(inactive._id) },
  });
  assert.equal(already.nextError, undefined);
  assert.equal(already.res.statusCode, 200);
  assert.equal(already.res.body.message, "Store is already inactive.");
  assert.equal(saved, false);

  Store.findById = async () => null;
  const missing = await invoke(deactivateStore, {
    params: { id: String(oid()) },
  });
  assert.equal(missing.nextError.statusCode, 404);

  const invalid = await invoke(deactivateStore, { params: { id: "bad" } });
  assert.equal(invalid.nextError.statusCode, 400);
});

// ---------------------------------------------------------------------------
// HTTP route-level authorization (real Express app, mocked Mongoose)
// ---------------------------------------------------------------------------

test("store routes enforce authentication and role authorization end to end", async (t) => {
  const adminDoc = makeUserDoc("admin");
  const customerDoc = makeUserDoc("customer");
  const managerDoc = makeUserDoc("store_manager");
  const unassignedManagerDoc = makeUserDoc("store_manager");
  const storeDoc = makeStoreDoc({ managerId: managerDoc._id });
  managerDoc.assignedStoreId = storeDoc._id;
  const inactiveStoreDoc = makeStoreDoc({
    slug: "inactive-store",
    isActive: false,
  });

  const userMap = new Map(
    [adminDoc, customerDoc, managerDoc, unassignedManagerDoc].map((user) => [
      String(user._id),
      user,
    ])
  );

  const savedStores = [];
  const userUpdates = [];

  User.findById = async (id) => userMap.get(String(id)) ?? null;
  User.updateOne = async (filter, update) => {
    userUpdates.push({ filter, update });
    return { matchedCount: 1, modifiedCount: 1 };
  };
  Store.find = (filter) => ({
    sort: async () =>
      [storeDoc, inactiveStoreDoc].filter(
        (store) => store.isActive === filter.isActive
      ),
  });
  Store.findById = async (id) => {
    if (String(id) === String(storeDoc._id)) return storeDoc;
    if (String(id) === String(inactiveStoreDoc._id)) return inactiveStoreDoc;
    return null;
  };
  Store.findOne = async () => null;
  Store.prototype.save = async function () {
    savedStores.push(this);
    return this;
  };
  Store.deleteOne = async () => {
    throw new Error("rollback must not run");
  };

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const call = (path, { method = "GET", token, body } = {}) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(token ? { Cookie: `gb_access_token=${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  const adminToken = signAccessToken(adminDoc);
  const customerToken = signAccessToken(customerDoc);
  const managerToken = signAccessToken(managerDoc);
  const unassignedToken = signAccessToken(unassignedManagerDoc);

  // Public listing and detail
  const list = await call("/api/stores");
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.equal(listBody.data.stores.length, 1);
  assert.equal(listBody.data.stores[0].id, String(storeDoc._id));

  const inactiveDetail = await call(
    `/api/stores/${inactiveStoreDoc._id}`
  );
  assert.equal(inactiveDetail.status, 404);

  // Authentication required for write routes
  const anonymousCreate = await call("/api/stores", {
    method: "POST",
    body: { ...validStoreBody(), managerId: String(unassignedManagerDoc._id) },
  });
  assert.equal(anonymousCreate.status, 401);

  // Customer is forbidden from admin and manager operations
  const customerCreate = await call("/api/stores", {
    method: "POST",
    token: customerToken,
    body: { ...validStoreBody(), managerId: String(unassignedManagerDoc._id) },
  });
  assert.equal(customerCreate.status, 403);

  const customerUpdate = await call(`/api/stores/${storeDoc._id}`, {
    method: "PATCH",
    token: customerToken,
    body: { name: "Hijacked" },
  });
  assert.equal(customerUpdate.status, 403);

  const customerDelete = await call(`/api/stores/${storeDoc._id}`, {
    method: "DELETE",
    token: customerToken,
  });
  assert.equal(customerDelete.status, 403);

  const customerMyStore = await call("/api/stores/my-store", {
    token: customerToken,
  });
  assert.equal(customerMyStore.status, 403);

  // Manager cannot use admin route
  const managerUpdateAdminRoute = await call(
    `/api/stores/${storeDoc._id}`,
    {
      method: "PATCH",
      token: managerToken,
      body: { name: "Hijacked" },
    }
  );
  assert.equal(managerUpdateAdminRoute.status, 403);

  // Admin cannot use manager route
  const adminMyStore = await call("/api/stores/my-store", {
    token: adminToken,
  });
  assert.equal(adminMyStore.status, 403);

  // Manager can read own store
  const managerMyStore = await call("/api/stores/my-store", {
    token: managerToken,
  });
  assert.equal(managerMyStore.status, 200);
  const managerStoreBody = await managerMyStore.json();
  assert.equal(managerStoreBody.data.store.id, String(storeDoc._id));

  // Unassigned manager is blocked by requireStoreAccess
  const unassignedMyStore = await call("/api/stores/my-store", {
    token: unassignedToken,
  });
  assert.equal(unassignedMyStore.status, 403);

  // Manager cannot escalate privileged fields through the route
  const escalate = await call("/api/stores/my-store", {
    method: "PATCH",
    token: managerToken,
    body: { isActive: false },
  });
  assert.equal(escalate.status, 403);
  assert.equal(storeDoc.isActive, true);

  // Admin can create through the route and the manager claim is synchronized
  const adminCreate = await call("/api/stores", {
    method: "POST",
    token: adminToken,
    body: {
      ...validStoreBody({
        name: "Admin Created Store",
        slug: "admin-created-store",
      }),
      managerId: String(unassignedManagerDoc._id),
    },
  });
  assert.equal(adminCreate.status, 201);
  const createdBody = await adminCreate.json();
  assert.equal(createdBody.data.store.slug, "admin-created-store");
  assert.equal(
    createdBody.data.store.managerId,
    String(unassignedManagerDoc._id)
  );
  assert.equal(savedStores.length, 1);
  assert.equal(userUpdates.length, 1);
  assert.equal(
    String(userUpdates[0].update.$set.assignedStoreId),
    String(savedStores[0]._id)
  );
});
