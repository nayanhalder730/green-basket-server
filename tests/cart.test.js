import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import app from "../src/app.js";
import Cart from "../src/models/Cart.js";
import Product from "../src/models/Product.js";
import Store from "../src/models/Store.js";
import User from "../src/models/User.js";
import {
  addCartItem,
  clearCart,
  getCart,
  removeCartItem,
  updateCartItem,
} from "../src/controllers/cartController.js";
import { signAccessToken } from "../src/lib/jwt.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const originals = {
  cartFindOne: Cart.findOne,
  cartFindOneAndUpdate: Cart.findOneAndUpdate,
  cartCreate: Cart.create,
  productFind: Product.find,
  productFindById: Product.findById,
  productSave: Product.prototype.save,
  storeFindById: Store.findById,
  userFindById: User.findById,
};

test.afterEach(() => {
  Cart.findOne = originals.cartFindOne;
  Cart.findOneAndUpdate = originals.cartFindOneAndUpdate;
  Cart.create = originals.cartCreate;
  Product.find = originals.productFind;
  Product.findById = originals.productFindById;
  Product.prototype.save = originals.productSave;
  Store.findById = originals.storeFindById;
  User.findById = originals.userFindById;
});

// ---------------------------------------------------------------------------
// Test data and helper utilities
//
// All database access in this file is mocked in memory. The HTTP tests use the
// real Express app, route middleware, and controllers over loopback HTTP, but
// they are NOT live MongoDB integration tests.
// ---------------------------------------------------------------------------

function oid() {
  return new mongoose.Types.ObjectId();
}

function makeStore(overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new Store({
    _id: oid(),
    name: "Green Basket Fresh",
    slug: `green-basket-${suffix}`,
    description: "Fresh produce and everyday essentials.",
    address: "12 Market Road, Dhaka",
    phone: "+8801712345678",
    email: `store-${suffix}@example.com`,
    managerId: oid(),
    isActive: true,
    ...overrides,
  });
}

function makeProduct(storeId, overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new Product({
    _id: oid(),
    name: "Organic Bananas",
    slug: `organic-bananas-${suffix}`,
    description: "Fresh organic bananas sourced from local farms.",
    price: 120,
    discountPrice: 100,
    category: "fresh fruits",
    brand: "Green Basket",
    images: ["https://example.com/images/bananas.jpg"],
    stock: 10,
    unit: "kg",
    storeId,
    isActive: true,
    isFeatured: false,
    ...overrides,
  });
}

function makeUserDoc(role, overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 10);

  return new User({
    _id: oid(),
    name: "Test User",
    email: `${role}-${suffix}@example.com`,
    authProvider: "local",
    role,
    isActive: true,
    assignedStoreId: null,
    ...overrides,
  });
}

function makeCartDoc({ userId, storeId = null, items = [] }) {
  const doc = new Cart({ userId, storeId, items });
  doc.createdAt = new Date("2025-01-01T00:00:00.000Z");
  doc.updatedAt = new Date("2025-01-01T00:00:00.000Z");
  return doc;
}

async function validateCartDocument(doc) {
  try {
    await doc.validate();
    return null;
  } catch (error) {
    return error;
  }
}

function hasPathError(error, path) {
  if (!error?.errors) return false;
  return Object.keys(error.errors).some(
    (key) => key === path || key.startsWith(`${path}.`)
  );
}

function duplicateKeyError(field = "userId") {
  const error = new Error(
    "E11000 duplicate key error collection: greenbasket.carts index: userId_1 dup key"
  );
  error.code = 11000;
  error.keyPattern = { [field]: 1 };
  return error;
}

/**
 * In-memory stand-in for Cart.findOne / Cart.create / Cart.findOneAndUpdate.
 * It understands exactly the filter and update shapes used by the controller
 * and applies them to real Mongoose Cart documents so schema casting and
 * validation still run.
 */
function installCartMock(initialCarts = []) {
  const carts = [...initialCarts];
  const calls = { findOne: [], findOneAndUpdate: [], create: [] };

  function matchesFilter(doc, filter = {}) {
    for (const [key, expected] of Object.entries(filter)) {
      if (key === "_id") {
        if (String(doc._id) !== String(expected)) return false;
        continue;
      }

      if (key === "userId") {
        if (String(doc.userId) !== String(expected)) return false;
        continue;
      }

      if (key === "storeId") {
        if (expected === null) {
          if (doc.storeId !== null) return false;
        } else if (
          !doc.storeId ||
          String(doc.storeId) !== String(expected)
        ) {
          return false;
        }
        continue;
      }

      if (key === "items.0") {
        if (expected?.$exists === false) {
          if (doc.items.length > 0) return false;
          continue;
        }
        throw new Error(`Unsupported items.0 filter: ${JSON.stringify(expected)}`);
      }

      if (key === "items.productId") {
        const productIds = doc.items.map((item) => String(item.productId));
        if (expected && typeof expected === "object" && "$ne" in expected) {
          if (productIds.includes(String(expected.$ne))) return false;
          continue;
        }
        if (!productIds.includes(String(expected))) return false;
        continue;
      }

      if (key === "items") {
        const elem = expected?.$elemMatch;
        if (!elem) {
          throw new Error(`Unsupported items filter: ${JSON.stringify(expected)}`);
        }

        const matched = doc.items.some((item) => {
          if (
            elem.productId !== undefined &&
            String(item.productId) !== String(elem.productId)
          ) {
            return false;
          }

          if (elem.quantity !== undefined) {
            if (
              elem.quantity &&
              typeof elem.quantity === "object" &&
              "$lte" in elem.quantity
            ) {
              return Number(item.quantity) <= Number(elem.quantity.$lte);
            }
            return Number(item.quantity) === Number(elem.quantity);
          }

          return true;
        });

        if (!matched) return false;
        continue;
      }

      throw new Error(`Unsupported cart filter key: ${key}`);
    }

    return true;
  }

  function applyUpdate(doc, filter, update) {
    if (update.$set) {
      for (const [key, value] of Object.entries(update.$set)) {
        if (key === "storeId") {
          doc.set("storeId", value);
        } else if (key === "items") {
          doc.set(
            "items",
            value.map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
            }))
          );
        } else if (key === "items.$.quantity") {
          const targetId = String(filter.items.$elemMatch.productId);
          const target = doc.items.find(
            (item) => String(item.productId) === targetId
          );
          if (!target) throw new Error("Mock: positional $set target missing");
          target.quantity = value;
        } else {
          throw new Error(`Unsupported $set key: ${key}`);
        }
      }
    }

    if (update.$inc) {
      for (const [key, value] of Object.entries(update.$inc)) {
        if (key !== "items.$.quantity") {
          throw new Error(`Unsupported $inc key: ${key}`);
        }
        const targetId = String(filter.items.$elemMatch.productId);
        const target = doc.items.find(
          (item) => String(item.productId) === targetId
        );
        if (!target) throw new Error("Mock: positional $inc target missing");
        target.quantity = Number(target.quantity) + Number(value);
      }
    }

    if (update.$push) {
      if (!update.$push.items) throw new Error("Unsupported $push");
      doc.items.push(update.$push.items);
    }

    if (update.$pull) {
      if (!update.$pull.items) throw new Error("Unsupported $pull");
      const condition = update.$pull.items;
      if (condition.productId === undefined) {
        throw new Error("Unsupported $pull condition");
      }
      const remaining = doc.items
        .filter((item) => String(item.productId) !== String(condition.productId))
        .map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
        }));
      doc.set("items", remaining);
    }

    doc.updatedAt = new Date();
  }

  Cart.findOne = async (filter = {}) => {
    calls.findOne.push(filter);
    return carts.find((doc) => matchesFilter(doc, filter)) ?? null;
  };

  Cart.findOneAndUpdate = async (filter = {}, update = {}, options = {}) => {
    calls.findOneAndUpdate.push({ filter, update, options });
    const doc = carts.find((candidate) => matchesFilter(candidate, filter));
    if (!doc) return null;
    applyUpdate(doc, filter, update);
    return doc;
  };

  Cart.create = async (payload) => {
    calls.create.push(payload);
    const doc = new Cart(payload);
    await doc.validate();
    if (carts.some((cart) => String(cart.userId) === String(doc.userId))) {
      throw duplicateKeyError("userId");
    }
    doc.createdAt = new Date();
    doc.updatedAt = new Date();
    carts.push(doc);
    return doc;
  };

  return { carts, calls };
}

function installCatalogMock({ products = [], stores = [] } = {}) {
  const productById = new Map(products.map((p) => [String(p._id), p]));
  const storeById = new Map(stores.map((s) => [String(s._id), s]));
  const calls = { productFind: [], productFindById: [], storeFindById: [] };

  Product.findById = async (id) => {
    calls.productFindById.push(String(id));
    return productById.get(String(id)) ?? null;
  };

  Product.find = async (filter = {}) => {
    calls.productFind.push(filter);
    const ids = filter?._id?.$in;
    if (!Array.isArray(ids)) {
      throw new Error(`Unsupported product filter: ${JSON.stringify(filter)}`);
    }
    const wanted = new Set(ids.map(String));
    return products.filter((product) => wanted.has(String(product._id)));
  };

  Store.findById = async (id) => {
    calls.storeFindById.push(String(id));
    return storeById.get(String(id)) ?? null;
  };

  return calls;
}

function installUserMock(users) {
  const byId = new Map(users.map((user) => [String(user._id), user]));
  const calls = [];

  User.findById = async (id) => {
    calls.push(String(id));
    return byId.get(String(id)) ?? null;
  };

  return calls;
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
  return (path, { method = "GET", token, body } = {}) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(token ? { Cookie: `gb_access_token=${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
}

// ---------------------------------------------------------------------------
// Cart model
// ---------------------------------------------------------------------------

test("Cart schema defines a unique user ref, store ref, item refs, timestamps, and indexes", () => {
  const userIdPath = Cart.schema.path("userId");
  assert.equal(userIdPath.instance, "ObjectId");
  assert.equal(userIdPath.options.ref, "User");
  assert.equal(userIdPath.options.required[0], true);
  assert.equal(userIdPath.options.unique, true);

  const storeIdPath = Cart.schema.path("storeId");
  assert.equal(storeIdPath.instance, "ObjectId");
  assert.equal(storeIdPath.options.ref, "Store");
  assert.equal(storeIdPath.options.default, null);

  const itemsPath = Cart.schema.path("items");
  assert.deepEqual(itemsPath.options.default, []);
  const itemSchema = itemsPath.schema;
  assert.equal(itemSchema.path("productId").instance, "ObjectId");
  assert.equal(itemSchema.path("productId").options.ref, "Product");
  assert.equal(itemSchema.path("productId").options.required[0], true);
  assert.equal(itemSchema.path("quantity").instance, "Number");
  assert.equal(itemSchema.path("quantity").options.required[0], true);
  assert.equal(itemSchema.path("_id"), undefined);

  assert.equal(Cart.schema.options.timestamps, true);

  const indexes = Cart.schema.indexes();
  assert.ok(
    indexes.some(
      ([keys, options]) => keys.userId === 1 && options.unique === true
    ),
    "expected a unique userId index"
  );
  assert.ok(
    indexes.some(([keys]) => keys["items.productId"] === 1),
    "expected an items.productId index"
  );

  const schemaPaths = Object.keys(Cart.schema.paths);
  for (const forbidden of [
    "price",
    "discountPrice",
    "unitPrice",
    "lineTotal",
    "subtotal",
    "total",
  ]) {
    assert.ok(
      !schemaPaths.includes(forbidden),
      `cart must not store client-controlled field ${forbidden}`
    );
  }
});

test("Cart model requires a valid user reference and applies empty cart defaults", async () => {
  const missingUser = await validateCartDocument(new Cart({}));
  assert.ok(missingUser?.errors?.userId);

  const invalidUser = await validateCartDocument(
    new Cart({ userId: "not-an-object-id" })
  );
  assert.ok(invalidUser?.errors?.userId);

  const empty = new Cart({ userId: oid() });
  await empty.validate();

  assert.equal(empty.storeId, null);
  assert.equal(empty.items.length, 0);
  assert.deepEqual(empty.toPublicJSON().items, []);
  assert.equal(empty.toPublicJSON().itemCount, 0);
  assert.equal(empty.toPublicJSON().storeId, null);
});

test("Cart model validates item refs, positive integer quantities, uniqueness, and store consistency", async () => {
  const storeId = oid();
  const productA = oid();
  const productB = oid();

  const valid = new Cart({
    userId: oid(),
    storeId,
    items: [
      { productId: productA, quantity: 1 },
      { productId: productB, quantity: 4 },
    ],
  });
  assert.equal(await validateCartDocument(valid), null);
  assert.equal(valid.items.length, 2);
  assert.equal(valid.toPublicJSON().itemCount, 5);
  assert.equal(valid.toPublicJSON().storeId, String(storeId));

  const missingProduct = await validateCartDocument(
    new Cart({
      userId: oid(),
      storeId,
      items: [{ quantity: 1 }],
    })
  );
  assert.ok(hasPathError(missingProduct, "items"), "expected productId error");

  const badProduct = await validateCartDocument(
    new Cart({
      userId: oid(),
      storeId,
      items: [{ productId: "bad", quantity: 1 }],
    })
  );
  assert.ok(hasPathError(badProduct, "items"), "expected cast error for productId");

  for (const quantity of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "two"]) {
    const error = await validateCartDocument(
      new Cart({
        userId: oid(),
        storeId,
        items: [{ productId: productA, quantity }],
      })
    );
    assert.ok(
      hasPathError(error, "items"),
      `expected quantity ${String(quantity)} to be rejected`
    );
  }

  const missingQuantity = await validateCartDocument(
    new Cart({
      userId: oid(),
      storeId,
      items: [{ productId: productA }],
    })
  );
  assert.ok(hasPathError(missingQuantity, "items"));

  const duplicate = await validateCartDocument(
    new Cart({
      userId: oid(),
      storeId,
      items: [
        { productId: productA, quantity: 1 },
        { productId: productA, quantity: 2 },
      ],
    })
  );
  assert.ok(duplicate?.errors?.items?.message);
  assert.match(duplicate.errors.items.message, /duplicate/i);

  const missingStore = await validateCartDocument(
    new Cart({
      userId: oid(),
      items: [{ productId: productA, quantity: 1 }],
    })
  );
  assert.ok(missingStore?.errors?.storeId);
  assert.match(missingStore.errors.storeId.message, /store is required/i);

  const invalidStore = await validateCartDocument(
    new Cart({
      userId: oid(),
      storeId: "bad",
      items: [{ productId: productA, quantity: 1 }],
    })
  );
  assert.ok(hasPathError(invalidStore, "storeId"));

  const emptyWithStore = new Cart({ userId: oid(), storeId, items: [] });
  await emptyWithStore.validate();
  assert.equal(emptyWithStore.storeId, null, "empty cart must not keep a storeId");
});

test("Cart public JSON omits internal fields, contains no pricing, and excludes __v", () => {
  const userId = oid();
  const storeId = oid();
  const productId = oid();
  const cart = makeCartDoc({
    userId,
    storeId,
    items: [{ productId, quantity: 2 }],
  });
  cart.__v = 7;

  const json = cart.toPublicJSON();
  assert.deepEqual(Object.keys(json).sort(), [
    "createdAt",
    "id",
    "itemCount",
    "items",
    "storeId",
    "updatedAt",
    "userId",
  ]);
  assert.equal(json.id, String(cart._id));
  assert.equal(json.userId, String(userId));
  assert.equal(json.storeId, String(storeId));
  assert.deepEqual(json.items, [{ productId: String(productId), quantity: 2 }]);
  assert.equal(json.itemCount, 2);
  assert.equal(json.__v, undefined);
  assert.equal(json._id, undefined);
  assert.equal(json.items[0]._id, undefined);
  assert.equal(json.price, undefined);
  assert.equal(json.subtotal, undefined);

  const serialized = JSON.parse(JSON.stringify(cart));
  assert.equal(serialized.__v, undefined);
  assert.equal(serialized.storeId, String(storeId));
  assert.deepEqual(serialized.items, [
    { productId: String(productId), quantity: 2 },
  ]);
});

// ---------------------------------------------------------------------------
// HTTP authentication, authorization, and isolation (mocked mongoose)
// ---------------------------------------------------------------------------

test("HTTP cart routes require authentication and the customer role", async (t) => {
  const customer = makeUserDoc("customer");
  const manager = makeUserDoc("store_manager");
  const admin = makeUserDoc("admin");
  const inactiveCustomer = makeUserDoc("customer", { isActive: false });

  installUserMock([customer, manager, admin, inactiveCustomer]);
  installCartMock([]);
  installCatalogMock({ products: [], stores: [] });

  const call = createHttpClient(await startTestServer(t));
  const endpoints = [
    ["GET", "/api/cart"],
    ["POST", "/api/cart/items"],
    ["PATCH", `/api/cart/items/${oid()}`],
    ["DELETE", `/api/cart/items/${oid()}`],
    ["DELETE", "/api/cart"],
  ];

  const customerToken = signAccessToken(customer);
  const managerToken = signAccessToken(manager);
  const adminToken = signAccessToken(admin);
  const inactiveToken = signAccessToken(inactiveCustomer);

  for (const [method, path] of endpoints) {
    const body =
      method === "GET" || method === "DELETE" ? undefined : { quantity: 1 };

    const unauthenticated = await call(path, { method, body });
    assert.equal(
      unauthenticated.status,
      401,
      `expected 401 without token for ${method} ${path}`
    );
    assert.equal((await unauthenticated.json()).success, false);

    for (const [label, token] of [
      ["store manager", managerToken],
      ["admin", adminToken],
    ]) {
      const forbidden = await call(path, { method, token, body });
      assert.equal(
        forbidden.status,
        403,
        `expected 403 for ${label} on ${method} ${path}`
      );
      assert.equal((await forbidden.json()).success, false);
    }

    const inactive = await call(path, { method, token: inactiveToken, body });
    assert.equal(
      inactive.status,
      403,
      `expected 403 for inactive customer on ${method} ${path}`
    );

    const invalid = await call(path, {
      method,
      token: "not-a-real-token",
      body,
    });
    assert.equal(
      invalid.status,
      401,
      `expected 401 for invalid token on ${method} ${path}`
    );
  }

  // A valid customer reaches the controllers.
  assert.equal((await call("/api/cart", { token: customerToken })).status, 200);
  assert.equal(
    (
      await call("/api/cart/items", {
        method: "POST",
        token: customerToken,
        body: {},
      })
    ).status,
    400
  );
  assert.equal(
    (
      await call(`/api/cart/items/${oid()}`, {
        method: "PATCH",
        token: customerToken,
        body: {},
      })
    ).status,
    400
  );
  assert.equal(
    (
      await call("/api/cart", {
        method: "DELETE",
        token: customerToken,
      })
    ).status,
    200
  );
});

test("HTTP cart access is isolated per authenticated customer", async (t) => {
  const customerA = makeUserDoc("customer");
  const customerB = makeUserDoc("customer");
  installUserMock([customerA, customerB]);

  const store = makeStore();
  const productA = makeProduct(store._id, {
    name: "Customer A Apples",
    price: 50,
    discountPrice: null,
  });
  const productB = makeProduct(store._id, {
    name: "Customer B Bread",
    price: 80,
    discountPrice: 70,
  });
  installCatalogMock({ products: [productA, productB], stores: [store] });

  const cartA = makeCartDoc({
    userId: customerA._id,
    storeId: store._id,
    items: [{ productId: productA._id, quantity: 2 }],
  });
  const cartB = makeCartDoc({
    userId: customerB._id,
    storeId: store._id,
    items: [{ productId: productB._id, quantity: 3 }],
  });
  const { calls } = installCartMock([cartA, cartB]);

  const call = createHttpClient(await startTestServer(t));
  const tokenA = signAccessToken(customerA);
  const tokenB = signAccessToken(customerB);

  // Query parameters cannot redirect the lookup to another customer.
  const getA = await call(`/api/cart?userId=${customerB._id}`, {
    token: tokenA,
  });
  assert.equal(getA.status, 200);
  const bodyA = (await getA.json()).data.cart;
  assert.equal(bodyA.id, String(cartA._id));
  assert.equal(bodyA.storeId, String(store._id));
  assert.deepEqual(
    bodyA.items.map((item) => item.productId),
    [String(productA._id)]
  );
  assert.ok(bodyA.items.every((item) => item.productId !== String(productB._id)));
  assert.ok(
    calls.findOne.every(
      (filter) => String(filter.userId) === String(customerA._id)
    ),
    "cart reads must always be scoped to req.user.id"
  );

  // A cannot update, remove, or clear B's item.
  const patchB = await call(`/api/cart/items/${productB._id}`, {
    method: "PATCH",
    token: tokenA,
    body: { quantity: 1 },
  });
  assert.equal(patchB.status, 404);

  const removeB = await call(`/api/cart/items/${productB._id}`, {
    method: "DELETE",
    token: tokenA,
  });
  assert.equal(removeB.status, 404);
  assert.equal(cartB.items[0].quantity, 3);

  // Clearing A's cart only clears A's cart.
  const clearA = await call("/api/cart", { method: "DELETE", token: tokenA });
  assert.equal(clearA.status, 200);
  const clearedBody = (await clearA.json()).data.cart;
  assert.equal(clearedBody.id, String(cartA._id));
  assert.deepEqual(clearedBody.items, []);
  assert.equal(cartA.storeId, null);

  const getB = await call("/api/cart", { token: tokenB });
  assert.equal(getB.status, 200);
  const bodyB = (await getB.json()).data.cart;
  assert.equal(bodyB.id, String(cartB._id));
  assert.deepEqual(
    bodyB.items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
    })),
    [{ productId: String(productB._id), quantity: 3 }]
  );
  assert.equal(cartB.items.length, 1);
  assert.equal(cartB.items[0].quantity, 3);
  assert.equal(String(cartB.storeId), String(store._id));
  assert.equal(productA.stock, 10);
  assert.equal(productB.stock, 10);
});

// ---------------------------------------------------------------------------
// HTTP add item
// ---------------------------------------------------------------------------

test("HTTP add creates the cart from DB product data and increments an existing item", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const product = makeProduct(store._id, {
    name: "Organic Bananas",
    price: 120,
    discountPrice: 100,
    stock: 10,
  });
  const catalogCalls = installCatalogMock({
    products: [product],
    stores: [store],
  });
  const { carts } = installCartMock([]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const first = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(product._id), quantity: 2 },
  });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.success, true);
  assert.equal(firstBody.message, "Item added to cart.");
  const cart1 = firstBody.data.cart;

  assert.equal(carts.length, 1);
  assert.ok(cart1.id);
  assert.equal(cart1.storeId, String(store._id));
  assert.deepEqual(cart1.store, {
    id: String(store._id),
    name: store.name,
    slug: store.slug,
    logo: null,
    isActive: true,
  });
  assert.equal(cart1.items.length, 1);

  const item1 = cart1.items[0];
  assert.equal(item1.productId, String(product._id));
  assert.equal(item1.quantity, 2);
  assert.equal(item1.unitPrice, 100, "discountPrice from DB is the effective price");
  assert.equal(item1.lineTotal, 200);
  assert.equal(item1.available, true);
  assert.equal(item1.unavailableReason, null);
  assert.equal(item1.product.name, "Organic Bananas");
  assert.equal(item1.product.slug, product.slug);
  assert.deepEqual(item1.product.images, [
    "https://example.com/images/bananas.jpg",
  ]);
  assert.equal(item1.product.price, 120);
  assert.equal(item1.product.discountPrice, 100);
  assert.equal(item1.product.stock, 10);
  assert.equal(item1.product.unit, "kg");
  assert.equal(item1.product.isActive, true);
  assert.equal(item1.product.__v, undefined);
  assert.equal(item1.product._id, undefined);
  assert.equal(cart1.itemCount, 2);
  assert.equal(cart1.subtotal, 200);
  assert.equal(cart1.hasUnavailableItems, false);
  assert.equal(cart1.userId, undefined);

  // Adding the same product again increases the quantity.
  const second = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(product._id), quantity: 1 },
  });
  assert.equal(second.status, 200);
  const secondBody = await second.json();
  assert.equal(secondBody.message, "Cart item quantity updated.");
  const cart2 = secondBody.data.cart;
  assert.equal(carts.length, 1);
  assert.equal(cart2.id, cart1.id);
  assert.equal(cart2.storeId, String(store._id));
  assert.equal(cart2.items.length, 1);
  assert.equal(cart2.items[0].quantity, 3);
  assert.equal(cart2.items[0].lineTotal, 300);
  assert.equal(cart2.itemCount, 3);
  assert.equal(cart2.subtotal, 300);

  // GET returns the same DB-derived view.
  const getRes = await call("/api/cart", { token });
  assert.equal(getRes.status, 200);
  const getBody = await getRes.json();
  assert.equal(getBody.data.cart.id, cart1.id);
  assert.equal(getBody.data.cart.items[0].quantity, 3);
  assert.equal(getBody.data.cart.subtotal, 300);
  assert.equal(carts[0].items.length, 1);
  assert.equal(carts[0].items[0].quantity, 3);

  assert.ok(catalogCalls.productFindById.length >= 2);
  assert.ok(catalogCalls.storeFindById.length >= 3);
  assert.equal(product.stock, 10, "cart operations must not reduce stock");
});

test("HTTP add allows same-store products and rejects a different store with 409", async (t) => {
  const customer = makeUserDoc("customer");
  const storeA = makeStore();
  const storeB = makeStore();
  const productA1 = makeProduct(storeA._id, {
    name: "Bananas",
    price: 50,
    discountPrice: null,
    stock: 8,
  });
  const productA2 = makeProduct(storeA._id, {
    name: "Apples",
    price: 80,
    discountPrice: 70,
    stock: 8,
  });
  const productB = makeProduct(storeB._id, {
    name: "Milk",
    price: 60,
    discountPrice: null,
    stock: 8,
  });
  installCatalogMock({
    products: [productA1, productA2, productB],
    stores: [storeA, storeB],
  });
  const { carts } = installCartMock([]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const addA1 = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(productA1._id), quantity: 1 },
  });
  assert.equal(addA1.status, 200);

  const addA2 = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(productA2._id), quantity: 2 },
  });
  assert.equal(addA2.status, 200);
  const sameStoreBody = (await addA2.json()).data.cart;
  assert.equal(sameStoreBody.storeId, String(storeA._id));
  assert.deepEqual(
    sameStoreBody.items.map((item) => [item.productId, item.quantity]),
    [
      [String(productA1._id), 1],
      [String(productA2._id), 2],
    ]
  );
  assert.equal(sameStoreBody.subtotal, 50 + 70 * 2);
  assert.equal(sameStoreBody.itemCount, 3);

  const before = {
    storeId: String(carts[0].storeId),
    items: carts[0].items.map((item) => ({
      productId: String(item.productId),
      quantity: item.quantity,
    })),
  };

  const crossStore = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(productB._id), quantity: 1 },
  });
  assert.equal(crossStore.status, 409);
  const crossBody = await crossStore.json();
  assert.equal(crossBody.success, false);
  assert.match(crossBody.message, /one store/i);

  assert.equal(carts.length, 1, "existing cart must never be replaced");
  assert.equal(String(carts[0].storeId), before.storeId);
  assert.deepEqual(
    carts[0].items.map((item) => ({
      productId: String(item.productId),
      quantity: item.quantity,
    })),
    before.items,
    "existing cart items must remain unchanged after a 409"
  );
  assert.equal(productA1.stock, 8);
  assert.equal(productA2.stock, 8);
  assert.equal(productB.stock, 8);
});

test("HTTP add rejects client-supplied price, storeId, userId, totals, and unexpected fields", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const otherStore = makeStore();
  const product = makeProduct(store._id, {
    price: 120,
    discountPrice: 100,
    stock: 10,
  });
  const catalogCalls = installCatalogMock({
    products: [product],
    stores: [store, otherStore],
  });
  const { carts, calls } = installCartMock([]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const forbiddenFields = [
    ["price", 1],
    ["discountPrice", 1],
    ["unitPrice", 1],
    ["lineTotal", 1],
    ["subtotal", 1],
    ["total", 1],
    ["storeId", String(otherStore._id)],
    ["userId", String(oid())],
    ["items", []],
    ["role", "admin"],
    ["isActive", false],
    ["createdAt", new Date().toISOString()],
  ];

  for (const [field, value] of forbiddenFields) {
    const response = await call("/api/cart/items", {
      method: "POST",
      token,
      body: { productId: String(product._id), quantity: 1, [field]: value },
    });
    assert.equal(response.status, 400, `expected 400 for client field ${field}`);
    const body = await response.json();
    assert.equal(body.success, false);
    assert.match(body.message, new RegExp(field));
  }

  assert.equal(carts.length, 0);
  assert.equal(calls.create.length, 0);
  assert.equal(calls.findOne.length, 0);
  assert.equal(calls.findOneAndUpdate.length, 0);
  assert.equal(
    catalogCalls.productFindById.length,
    0,
    "unexpected fields must be rejected before DB lookups"
  );

  // PATCH similarly rejects any field other than quantity.
  const patchCart = makeCartDoc({
    userId: customer._id,
    storeId: store._id,
    items: [{ productId: product._id, quantity: 1 }],
  });
  installCartMock([patchCart]);

  for (const [field, value] of [
    ["price", 1],
    ["storeId", String(otherStore._id)],
    ["userId", String(oid())],
    ["subtotal", 1],
    ["productId", String(oid())],
  ]) {
    const response = await call(`/api/cart/items/${product._id}`, {
      method: "PATCH",
      token,
      body: { quantity: 2, [field]: value },
    });
    assert.equal(response.status, 400, `expected 400 for PATCH field ${field}`);
    assert.match((await response.json()).message, new RegExp(field));
  }
  assert.equal(patchCart.items[0].quantity, 1);

  // A valid request still uses only trusted DB values.
  installCartMock([]);
  const valid = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(product._id), quantity: 1 },
  });
  assert.equal(valid.status, 200);
  const validBody = (await valid.json()).data.cart;
  assert.equal(validBody.items[0].unitPrice, 100);
  assert.equal(validBody.items[0].lineTotal, 100);
  assert.equal(validBody.subtotal, 100);
  assert.equal(validBody.storeId, String(store._id));
});

test("HTTP add validates identifiers, quantity, product status, and store status before mutation", async (t) => {
  const customer = makeUserDoc("customer");
  const activeStore = makeStore();
  const inactiveStore = makeStore({ isActive: false });
  const activeProduct = makeProduct(activeStore._id);
  const inactiveProduct = makeProduct(activeStore._id, { isActive: false });
  const inactiveStoreProduct = makeProduct(inactiveStore._id);
  const orphanStoreProduct = makeProduct(oid());
  const zeroStockProduct = makeProduct(activeStore._id, { stock: 0 });

  const catalogCalls = installCatalogMock({
    products: [
      activeProduct,
      inactiveProduct,
      inactiveStoreProduct,
      orphanStoreProduct,
      zeroStockProduct,
    ],
    stores: [activeStore, inactiveStore],
  });
  const { carts, calls } = installCartMock([]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const invalidBodies = [
    {},
    { productId: "not-an-object-id", quantity: 1 },
    { productId: "123", quantity: 1 },
    { productId: String(activeProduct._id), quantity: 0 },
    { productId: String(activeProduct._id), quantity: -2 },
    { productId: String(activeProduct._id), quantity: 1.5 },
    { productId: String(activeProduct._id), quantity: "2" },
    { productId: String(activeProduct._id), quantity: null },
    { productId: String(activeProduct._id) },
    { productId: 12345, quantity: 1 },
    { productId: String(activeProduct._id), quantity: Number.MAX_SAFE_INTEGER + 1 },
  ];

  for (const body of invalidBodies) {
    const response = await call("/api/cart/items", {
      method: "POST",
      token,
      body,
    });
    assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal((await response.json()).success, false);
  }

  assert.equal(calls.findOne.length, 0, "invalid input must not touch carts");
  assert.equal(calls.create.length, 0);
  assert.equal(calls.findOneAndUpdate.length, 0);
  assert.equal(
    catalogCalls.productFindById.length,
    0,
    "invalid input must not query products"
  );

  const missing = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(oid()), quantity: 1 },
  });
  assert.equal(missing.status, 404);
  assert.match((await missing.json()).message, /not found/i);

  for (const [label, product, pattern] of [
    ["inactive product", inactiveProduct, /not available/i],
    ["product in inactive store", inactiveStoreProduct, /store.*unavailable/i],
    ["product with missing store", orphanStoreProduct, /store.*unavailable/i],
    ["out of stock product", zeroStockProduct, /insufficient stock/i],
  ]) {
    const response = await call("/api/cart/items", {
      method: "POST",
      token,
      body: { productId: String(product._id), quantity: 1 },
    });
    assert.equal(response.status, 409, `expected 409 for ${label}`);
    assert.match((await response.json()).message, pattern);
  }

  assert.equal(carts.length, 0);
  assert.equal(calls.create.length, 0);
  assert.equal(calls.findOneAndUpdate.length, 0);
  assert.equal(activeProduct.stock, 10);
});

test("HTTP add enforces available stock and combined quantity limits without reducing stock", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const product = makeProduct(store._id, {
    price: 40,
    discountPrice: null,
    stock: 5,
  });
  installCatalogMock({ products: [product], stores: [store] });
  const { carts, calls } = installCartMock([]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const tooMany = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(product._id), quantity: 6 },
  });
  assert.equal(tooMany.status, 409);
  assert.match((await tooMany.json()).message, /only 5 available/i);
  assert.equal(carts.length, 0);
  assert.equal(product.stock, 5);

  const addThree = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(product._id), quantity: 3 },
  });
  assert.equal(addThree.status, 200);

  const overCombined = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(product._id), quantity: 3 },
  });
  assert.equal(overCombined.status, 409);
  assert.match((await overCombined.json()).message, /already have 3/i);
  assert.equal(carts[0].items[0].quantity, 3);

  const toExactStock = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(product._id), quantity: 2 },
  });
  assert.equal(toExactStock.status, 200);
  const exactBody = (await toExactStock.json()).data.cart;
  assert.equal(exactBody.items[0].quantity, 5);
  assert.equal(exactBody.subtotal, 200);

  const beyondStock = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(product._id), quantity: 1 },
  });
  assert.equal(beyondStock.status, 409);
  assert.equal(carts[0].items[0].quantity, 5);
  assert.equal(product.stock, 5, "stock must not be deducted by cart operations");
  assert.equal(
    calls.findOneAndUpdate.filter((entry) => entry.update.$inc).length,
    1
  );
});

// ---------------------------------------------------------------------------
// HTTP update item
// ---------------------------------------------------------------------------

test("HTTP update validates quantity/input, rechecks availability and stock, and uses DB prices", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const product = makeProduct(store._id, {
    price: 120,
    discountPrice: 100,
    stock: 5,
  });
  installCatalogMock({ products: [product], stores: [store] });
  const cart = makeCartDoc({
    userId: customer._id,
    storeId: store._id,
    items: [{ productId: product._id, quantity: 2 }],
  });
  const { calls } = installCartMock([cart]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const updated = await call(`/api/cart/items/${product._id}`, {
    method: "PATCH",
    token,
    body: { quantity: 4 },
  });
  assert.equal(updated.status, 200);
  const updatedBody = await updated.json();
  assert.equal(updatedBody.message, "Cart item updated successfully.");
  assert.equal(updatedBody.data.cart.items[0].quantity, 4);
  assert.equal(updatedBody.data.cart.items[0].unitPrice, 100);
  assert.equal(updatedBody.data.cart.items[0].lineTotal, 400);
  assert.equal(updatedBody.data.cart.itemCount, 4);
  assert.equal(updatedBody.data.cart.subtotal, 400);
  assert.equal(product.stock, 5);

  // Exactly stock is allowed; over stock is rejected and state is unchanged.
  const exact = await call(`/api/cart/items/${product._id}`, {
    method: "PATCH",
    token,
    body: { quantity: 5 },
  });
  assert.equal(exact.status, 200);
  assert.equal((await exact.json()).data.cart.items[0].quantity, 5);

  const overStock = await call(`/api/cart/items/${product._id}`, {
    method: "PATCH",
    token,
    body: { quantity: 6 },
  });
  assert.equal(overStock.status, 409);
  assert.match((await overStock.json()).message, /only 5 available/i);
  assert.equal(cart.items[0].quantity, 5);

  const invalidBodies = [
    { quantity: 0 },
    { quantity: -1 },
    { quantity: 1.5 },
    { quantity: "2" },
    { quantity: null },
    {},
  ];
  const cartCallsBefore = calls.findOne.length;

  for (const body of invalidBodies) {
    const response = await call(`/api/cart/items/${product._id}`, {
      method: "PATCH",
      token,
      body,
    });
    assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(body)}`);
  }
  assert.equal(
    calls.findOne.length,
    cartCallsBefore,
    "invalid quantity must be rejected before DB access"
  );

  const badId = await call("/api/cart/items/not-an-object-id", {
    method: "PATCH",
    token,
    body: { quantity: 2 },
  });
  assert.equal(badId.status, 400);
  assert.equal(calls.findOne.length, cartCallsBefore);

  // A product that is not in this customer's cart returns 404.
  const absent = await call(`/api/cart/items/${oid()}`, {
    method: "PATCH",
    token,
    body: { quantity: 2 },
  });
  assert.equal(absent.status, 404);
  assert.equal(cart.items[0].quantity, 5);

  // Product availability is rechecked.
  product.isActive = false;
  const inactiveProduct = await call(`/api/cart/items/${product._id}`, {
    method: "PATCH",
    token,
    body: { quantity: 2 },
  });
  assert.equal(inactiveProduct.status, 409);
  assert.match((await inactiveProduct.json()).message, /no longer available/i);
  product.isActive = true;

  // Store activity is rechecked.
  store.isActive = false;
  const inactiveStore = await call(`/api/cart/items/${product._id}`, {
    method: "PATCH",
    token,
    body: { quantity: 2 },
  });
  assert.equal(inactiveStore.status, 409);
  assert.match((await inactiveStore.json()).message, /store is currently unavailable/i);
  store.isActive = true;

  // Reduced stock is enforced against the requested quantity.
  product.stock = 3;
  const reducedStock = await call(`/api/cart/items/${product._id}`, {
    method: "PATCH",
    token,
    body: { quantity: 4 },
  });
  assert.equal(reducedStock.status, 409);
  assert.equal(cart.items[0].quantity, 5);

  // A product reassigned to another store is no longer valid for this cart.
  product.stock = 5;
  const otherStore = makeStore();
  product.storeId = otherStore._id;
  installCatalogMock({ products: [product], stores: [store, otherStore] });
  const movedProduct = await call(`/api/cart/items/${product._id}`, {
    method: "PATCH",
    token,
    body: { quantity: 2 },
  });
  assert.equal(movedProduct.status, 409);
  assert.match((await movedProduct.json()).message, /cart's store/i);
  assert.equal(cart.items[0].quantity, 5);

  // A deleted product is rejected.
  installCatalogMock({ products: [], stores: [store, otherStore] });
  const deletedProduct = await call(`/api/cart/items/${product._id}`, {
    method: "PATCH",
    token,
    body: { quantity: 2 },
  });
  assert.equal(deletedProduct.status, 409);
  assert.equal(cart.items[0].quantity, 5);
  assert.equal(product.stock, 5);
});

// ---------------------------------------------------------------------------
// HTTP remove item
// ---------------------------------------------------------------------------

test("HTTP remove deletes only the specified item and resets storeId when the cart becomes empty", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore();
  const otherStore = makeStore();
  const productA = makeProduct(store._id, {
    name: "Bananas",
    price: 50,
    discountPrice: null,
    stock: 7,
  });
  const productB = makeProduct(store._id, {
    name: "Bread",
    price: 80,
    discountPrice: 70,
    stock: 7,
  });
  const productOtherStore = makeProduct(otherStore._id, {
    name: "Other Store Product",
    price: 30,
    discountPrice: null,
    stock: 7,
  });

  installCatalogMock({
    products: [productA, productB, productOtherStore],
    stores: [store, otherStore],
  });
  const cart = makeCartDoc({
    userId: customer._id,
    storeId: store._id,
    items: [
      { productId: productA._id, quantity: 1 },
      { productId: productB._id, quantity: 2 },
    ],
  });
  const { carts } = installCartMock([cart]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const badId = await call("/api/cart/items/bad-id", {
    method: "DELETE",
    token,
  });
  assert.equal(badId.status, 400);

  const removeA = await call(`/api/cart/items/${productA._id}`, {
    method: "DELETE",
    token,
  });
  assert.equal(removeA.status, 200);
  const removeABody = await removeA.json();
  assert.equal(removeABody.message, "Item removed from cart.");
  assert.equal(removeABody.data.cart.storeId, String(store._id));
  assert.deepEqual(
    removeABody.data.cart.items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
    })),
    [{ productId: String(productB._id), quantity: 2 }]
  );
  assert.equal(removeABody.data.cart.itemCount, 2);
  assert.equal(removeABody.data.cart.subtotal, 140);
  assert.equal(carts.length, 1);

  const removeAgain = await call(`/api/cart/items/${productA._id}`, {
    method: "DELETE",
    token,
  });
  assert.equal(removeAgain.status, 404);

  const missing = await call(`/api/cart/items/${oid()}`, {
    method: "DELETE",
    token,
  });
  assert.equal(missing.status, 404);

  const otherCustomerProduct = await call(
    `/api/cart/items/${productOtherStore._id}`,
    { method: "DELETE", token }
  );
  assert.equal(otherCustomerProduct.status, 404);

  // Removing the final item clears storeId on the retained cart document.
  const removeB = await call(`/api/cart/items/${productB._id}`, {
    method: "DELETE",
    token,
  });
  assert.equal(removeB.status, 200);
  const removeBBody = await removeB.json();
  assert.deepEqual(removeBBody.data.cart.items, []);
  assert.equal(removeBBody.data.cart.storeId, null);
  assert.equal(removeBBody.data.cart.store, null);
  assert.equal(removeBBody.data.cart.itemCount, 0);
  assert.equal(removeBBody.data.cart.subtotal, 0);
  assert.equal(removeBBody.data.cart.id, String(cart._id));
  assert.equal(cart.items.length, 0);
  assert.equal(cart.storeId, null);

  const getAfter = await call("/api/cart", { token });
  assert.equal(getAfter.status, 200);
  const afterBody = (await getAfter.json()).data.cart;
  assert.equal(afterBody.id, String(cart._id));
  assert.deepEqual(afterBody.items, []);
  assert.equal(afterBody.storeId, null);
  assert.equal(productA.stock, 7);
  assert.equal(productB.stock, 7);
  assert.equal(productOtherStore.stock, 7);
});

// ---------------------------------------------------------------------------
// HTTP read policy for unavailable items
// ---------------------------------------------------------------------------

test("HTTP GET keeps unavailable items visible with reasons and DB pricing instead of deleting them", async (t) => {
  const customer = makeUserDoc("customer");
  const ownStore = makeStore();
  const otherStore = makeStore();
  const activeProduct = makeProduct(ownStore._id, {
    name: "Active Apples",
    price: 50,
    discountPrice: null,
    stock: 5,
  });
  const inactiveProduct = makeProduct(ownStore._id, {
    name: "Inactive Bread",
    price: 80,
    discountPrice: 70,
    stock: 5,
    isActive: false,
  });
  const lowStockProduct = makeProduct(ownStore._id, {
    name: "Low Stock Honey",
    price: 200,
    discountPrice: null,
    stock: 1,
  });
  const movedProduct = makeProduct(otherStore._id, {
    name: "Moved Milk",
    price: 60,
    discountPrice: null,
    stock: 5,
  });
  const missingProductId = oid();

  const catalogCalls = installCatalogMock({
    products: [activeProduct, inactiveProduct, lowStockProduct, movedProduct],
    stores: [ownStore, otherStore],
  });

  const seededItems = [
    { productId: activeProduct._id, quantity: 2 },
    { productId: inactiveProduct._id, quantity: 1 },
    { productId: lowStockProduct._id, quantity: 3 },
    { productId: movedProduct._id, quantity: 1 },
    { productId: missingProductId, quantity: 4 },
  ];
  const cart = makeCartDoc({
    userId: customer._id,
    storeId: ownStore._id,
    items: seededItems,
  });
  installCartMock([cart]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const res = await call("/api/cart", { token });
  assert.equal(res.status, 200);
  const view = (await res.json()).data.cart;

  assert.equal(view.id, String(cart._id));
  assert.equal(view.storeId, String(ownStore._id));
  assert.deepEqual(view.store, {
    id: String(ownStore._id),
    name: ownStore.name,
    slug: ownStore.slug,
    logo: null,
    isActive: true,
  });
  assert.deepEqual(
    view.items.map((item) => item.productId),
    seededItems.map((item) => String(item.productId))
  );
  assert.deepEqual(
    view.items.map((item) => item.quantity),
    [2, 1, 3, 1, 4]
  );
  assert.equal(view.itemCount, 11);

  const [active, inactive, lowStock, moved, missing] = view.items;

  assert.equal(active.available, true);
  assert.equal(active.unavailableReason, null);
  assert.equal(active.unitPrice, 50);
  assert.equal(active.lineTotal, 100);

  assert.equal(inactive.available, false);
  assert.equal(inactive.unavailableReason, "PRODUCT_INACTIVE");
  assert.equal(inactive.product.isActive, false);
  assert.equal(inactive.product.name, "Inactive Bread");
  assert.equal(inactive.unitPrice, 70);
  assert.equal(inactive.lineTotal, 70);

  assert.equal(lowStock.available, false);
  assert.equal(lowStock.unavailableReason, "INSUFFICIENT_STOCK");
  assert.equal(lowStock.unitPrice, 200);
  assert.equal(lowStock.lineTotal, 600);

  assert.equal(moved.available, false);
  assert.equal(moved.unavailableReason, "PRODUCT_STORE_CHANGED");
  assert.equal(moved.product.storeId, String(otherStore._id));
  assert.equal(moved.unitPrice, 60);
  assert.equal(moved.lineTotal, 60);

  assert.equal(missing.available, false);
  assert.equal(missing.unavailableReason, "PRODUCT_NOT_FOUND");
  assert.equal(missing.product, null);
  assert.equal(missing.unitPrice, null);
  assert.equal(missing.lineTotal, null);

  assert.equal(view.subtotal, 100 + 70 + 600 + 60);
  assert.equal(view.hasUnavailableItems, true);
  assert.equal(catalogCalls.productFind.length, 1);
  assert.equal(catalogCalls.productFind[0]._id.$in.length, 5);

  // Nothing was silently removed or modified in storage.
  assert.equal(cart.items.length, 5);
  assert.deepEqual(
    cart.items.map((item) => String(item.productId)),
    seededItems.map((item) => String(item.productId))
  );
  assert.equal(activeProduct.stock, 5);
  assert.equal(inactiveProduct.stock, 5);

  // An unavailable item is removed only when the customer explicitly deletes it.
  const removeInactive = await call(
    `/api/cart/items/${inactiveProduct._id}`,
    { method: "DELETE", token }
  );
  assert.equal(removeInactive.status, 200);
  const removedView = (await removeInactive.json()).data.cart;
  assert.equal(
    removedView.items.some(
      (item) => item.productId === String(inactiveProduct._id)
    ),
    false
  );
  assert.equal(removedView.storeId, String(ownStore._id));
  assert.equal(removedView.items.length, 4);
});

test("HTTP GET flags items unavailable when the cart's store is inactive without deleting them", async (t) => {
  const customer = makeUserDoc("customer");
  const store = makeStore({ isActive: false });
  const product = makeProduct(store._id, {
    price: 30,
    discountPrice: 25,
    stock: 4,
  });
  installCatalogMock({ products: [product], stores: [store] });
  const cart = makeCartDoc({
    userId: customer._id,
    storeId: store._id,
    items: [{ productId: product._id, quantity: 2 }],
  });
  installCartMock([cart]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const res = await call("/api/cart", { token: signAccessToken(customer) });
  assert.equal(res.status, 200);
  const view = (await res.json()).data.cart;

  assert.equal(view.store.isActive, false);
  assert.equal(view.items[0].available, false);
  assert.equal(view.items[0].unavailableReason, "STORE_UNAVAILABLE");
  assert.equal(view.items[0].unitPrice, 25);
  assert.equal(view.items[0].lineTotal, 50);
  assert.equal(view.subtotal, 50);
  assert.equal(view.hasUnavailableItems, true);
  assert.equal(cart.items.length, 1);
  assert.equal(String(cart.storeId), String(store._id));
});

// ---------------------------------------------------------------------------
// HTTP clear cart and empty cart behavior
// ---------------------------------------------------------------------------

test("HTTP clear empties the cart, resets storeId, is idempotent, and allows adding from a new store", async (t) => {
  const customer = makeUserDoc("customer");
  const storeA = makeStore();
  const storeB = makeStore();
  const productA = makeProduct(storeA._id, { stock: 6 });
  const productB = makeProduct(storeB._id, { stock: 6 });
  installCatalogMock({
    products: [productA, productB],
    stores: [storeA, storeB],
  });

  const cart = makeCartDoc({
    userId: customer._id,
    storeId: storeA._id,
    items: [
      { productId: productA._id, quantity: 2 },
      { productId: oid(), quantity: 1 },
    ],
  });
  const { carts } = installCartMock([cart]);
  installUserMock([customer]);

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const cleared = await call("/api/cart", { method: "DELETE", token });
  assert.equal(cleared.status, 200);
  const clearedBody = await cleared.json();
  assert.equal(clearedBody.success, true);
  assert.equal(clearedBody.message, "Cart cleared successfully.");
  assert.equal(clearedBody.data.cart.id, String(cart._id));
  assert.deepEqual(clearedBody.data.cart.items, []);
  assert.equal(clearedBody.data.cart.storeId, null);
  assert.equal(clearedBody.data.cart.store, null);
  assert.equal(clearedBody.data.cart.itemCount, 0);
  assert.equal(clearedBody.data.cart.subtotal, 0);
  assert.equal(clearedBody.data.cart.hasUnavailableItems, false);
  assert.equal(carts.length, 1);
  assert.equal(cart.items.length, 0);
  assert.equal(cart.storeId, null);

  // Clearing an already empty cart is safe.
  const clearedAgain = await call("/api/cart", { method: "DELETE", token });
  assert.equal(clearedAgain.status, 200);
  const againBody = (await clearedAgain.json()).data.cart;
  assert.deepEqual(againBody.items, []);
  assert.equal(againBody.storeId, null);
  assert.equal(againBody.id, String(cart._id));

  // GET on the retained empty cart is graceful.
  const getEmpty = await call("/api/cart", { token });
  assert.equal(getEmpty.status, 200);
  const emptyBody = (await getEmpty.json()).data.cart;
  assert.equal(emptyBody.id, String(cart._id));
  assert.equal(emptyBody.storeId, null);
  assert.equal(emptyBody.store, null);
  assert.deepEqual(emptyBody.items, []);
  assert.equal(emptyBody.subtotal, 0);

  // After clearing, the cart may establish a different store.
  const addFromB = await call("/api/cart/items", {
    method: "POST",
    token,
    body: { productId: String(productB._id), quantity: 1 },
  });
  assert.equal(addFromB.status, 200);
  const addFromBBody = (await addFromB.json()).data.cart;
  assert.equal(addFromBBody.storeId, String(storeB._id));
  assert.deepEqual(
    addFromBBody.items.map((item) => item.productId),
    [String(productB._id)]
  );
  assert.equal(productA.stock, 6);
  assert.equal(productB.stock, 6);

  // Clearing a customer with no cart document is also safe.
  const newCustomer = makeUserDoc("customer");
  installUserMock([customer, newCustomer]);
  const noCart = await call("/api/cart", {
    method: "DELETE",
    token: signAccessToken(newCustomer),
  });
  assert.equal(noCart.status, 200);
  const noCartBody = await noCart.json();
  assert.equal(noCartBody.success, true);
  assert.deepEqual(noCartBody.data.cart, {
    id: null,
    storeId: null,
    store: null,
    items: [],
    itemCount: 0,
    subtotal: 0,
    hasUnavailableItems: false,
    createdAt: null,
    updatedAt: null,
  });
});

test("HTTP GET returns an empty cart without creating a document, and mutations on a missing cart are 404", async (t) => {
  const customer = makeUserDoc("customer");
  installUserMock([customer]);
  const { carts, calls } = installCartMock([]);
  installCatalogMock({ products: [], stores: [] });

  const call = createHttpClient(await startTestServer(t));
  const token = signAccessToken(customer);

  const res = await call("/api/cart", { token });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.success, true);
  assert.deepEqual(body.data.cart, {
    id: null,
    storeId: null,
    store: null,
    items: [],
    itemCount: 0,
    subtotal: 0,
    hasUnavailableItems: false,
    createdAt: null,
    updatedAt: null,
  });

  const patch = await call(`/api/cart/items/${oid()}`, {
    method: "PATCH",
    token,
    body: { quantity: 2 },
  });
  assert.equal(patch.status, 404);

  const remove = await call(`/api/cart/items/${oid()}`, {
    method: "DELETE",
    token,
  });
  assert.equal(remove.status, 404);

  assert.equal(carts.length, 0, "reads and failed mutations must not create a cart");
  assert.equal(calls.create.length, 0);
  assert.equal(calls.findOneAndUpdate.length, 1, "only the failed remove attempted a filtered update");
});

// ---------------------------------------------------------------------------
// Controller error mapping and concurrency safeguards (direct invocation)
// ---------------------------------------------------------------------------

test("cart controller maps database failures to safe API errors without leaking internals", async () => {
  const userId = String(oid());
  const req = { user: { id: userId }, query: {}, params: {}, body: {} };

  // Missing authentication context is rejected before any DB access.
  installCartMock([]);
  let result = await invoke(getCart, { user: null, query: {} });
  assert.equal(result.nextError?.statusCode, 401);

  Cart.findOneAndUpdate = async () => {
    const error = new Error(
      'Cast to ObjectId failed for value "x" at path "userId"'
    );
    error.name = "CastError";
    throw error;
  };
  result = await invoke(clearCart, req);
  assert.equal(result.nextError?.statusCode, 400);
  assert.equal(result.nextError.message, "Invalid cart identifier or field value.");
  assert.doesNotMatch(result.nextError.message, /Cast to ObjectId|path/);

  Cart.findOneAndUpdate = async () => {
    const error = new Error("cart validation failed");
    error.name = "ValidationError";
    error.errors = {
      items: { message: "Cart cannot contain duplicate products." },
    };
    throw error;
  };
  result = await invoke(clearCart, req);
  assert.equal(result.nextError?.statusCode, 400);
  assert.equal(
    result.nextError.message,
    "Cart cannot contain duplicate products."
  );

  Cart.findOneAndUpdate = async () => {
    const error = new Error("cart validation failed");
    error.name = "ValidationError";
    error.errors = {
      "items.0.quantity": {
        message: 'Cast to Number failed for value "x"',
        kind: "CastError",
        name: "CastError",
      },
    };
    throw error;
  };
  result = await invoke(clearCart, req);
  assert.equal(result.nextError?.statusCode, 400);
  assert.equal(result.nextError.message, "Please provide valid cart details.");
  assert.doesNotMatch(result.nextError.message, /Cast to Number|items/);

  Cart.findOneAndUpdate = async () => {
    const error = new Error("plan cache version mismatch");
    error.name = "VersionError";
    throw error;
  };
  result = await invoke(clearCart, req);
  assert.equal(result.nextError?.statusCode, 409);
  assert.match(result.nextError.message, /modified by another request/i);

  Cart.findOneAndUpdate = async () => {
    const error = new Error(
      "E11000 duplicate key error collection: greenbasket.carts index: userId_1 dup key"
    );
    error.code = 11000;
    error.keyPattern = { userId: 1 };
    throw error;
  };
  result = await invoke(clearCart, req);
  assert.equal(result.nextError?.statusCode, 409);
  assert.equal(result.nextError.message, "A cart for this customer already exists.");
  assert.doesNotMatch(result.nextError.message, /E11000|collection|index:/i);

  Cart.findOneAndUpdate = async () => {
    throw new Error("mongodb://admin:secret@cluster internal stack trace");
  };
  result = await invoke(clearCart, req);
  assert.equal(result.nextError?.statusCode, 500);
  assert.equal(result.nextError.message, "Unable to complete the cart request.");
  assert.doesNotMatch(result.nextError.message, /mongodb|secret|stack/i);
  assert.ok(result.nextError.cause);

  // Read-path DB failure is also wrapped safely.
  installCartMock([
    makeCartDoc({
      userId,
      storeId: oid(),
      items: [{ productId: oid(), quantity: 1 }],
    }),
  ]);
  installCatalogMock({ products: [], stores: [] });
  Product.find = async () => {
    throw new Error("read error /var/lib/mongodb stack");
  };
  result = await invoke(getCart, req);
  assert.equal(result.nextError?.statusCode, 500);
  assert.equal(result.nextError.message, "Unable to complete the cart request.");
  assert.doesNotMatch(result.nextError.message, /mongodb|stack/i);
});

test("cart mutations retry guarded updates after concurrent changes and bound retry attempts", async () => {
  const customerId = oid();
  const userId = String(customerId);
  const store = makeStore();
  const productA = makeProduct(store._id, { stock: 5 });
  const productB = makeProduct(store._id, { stock: 5 });
  const user = { id: userId };
  installCatalogMock({ products: [productA, productB], stores: [store] });

  // 1. A guarded push misses once (simulating a concurrent change); retry succeeds.
  const cart = makeCartDoc({
    userId: customerId,
    storeId: store._id,
    items: [{ productId: productA._id, quantity: 1 }],
  });
  installCartMock([cart]);
  const realUpdate = Cart.findOneAndUpdate;
  let missOnce = true;
  let guardedCalls = 0;
  Cart.findOneAndUpdate = async (...args) => {
    guardedCalls += 1;
    if (missOnce) {
      missOnce = false;
      return null;
    }
    return realUpdate(...args);
  };

  let result = await invoke(addCartItem, {
    user,
    body: { productId: String(productB._id), quantity: 2 },
    params: {},
  });
  assert.equal(result.nextError, undefined);
  assert.equal(result.res.statusCode, 200);
  assert.equal(guardedCalls, 2, "add should retry after the first guarded update missed");
  assert.deepEqual(
    cart.items.map((item) => [String(item.productId), item.quantity]),
    [
      [String(productA._id), 1],
      [String(productB._id), 2],
    ]
  );
  assert.ok(result.res.body.data.cart.subtotal > 0);

  // 2. PATCH retries when its optimistic quantity guard misses once.
  const cart2 = makeCartDoc({
    userId: customerId,
    storeId: store._id,
    items: [{ productId: productA._id, quantity: 1 }],
  });
  installCartMock([cart2]);
  const realUpdate2 = Cart.findOneAndUpdate;
  let missedPatch = false;
  let patchGuardedCalls = 0;
  Cart.findOneAndUpdate = async (...args) => {
    patchGuardedCalls += 1;
    if (!missedPatch) {
      missedPatch = true;
      return null;
    }
    return realUpdate2(...args);
  };

  result = await invoke(updateCartItem, {
    user,
    params: { productId: String(productA._id) },
    body: { quantity: 4 },
  });
  assert.equal(result.nextError, undefined);
  assert.equal(result.res.statusCode, 200);
  assert.equal(patchGuardedCalls, 2);
  assert.equal(cart2.items[0].quantity, 4);

  // 3. Persistent guarded-update misses end in a bounded 409 conflict.
  const cart3 = makeCartDoc({
    userId: customerId,
    storeId: store._id,
    items: [{ productId: productA._id, quantity: 1 }],
  });
  installCartMock([cart3]);
  let attempts = 0;
  Cart.findOneAndUpdate = async () => {
    attempts += 1;
    return null;
  };

  result = await invoke(addCartItem, {
    user,
    body: { productId: String(productB._id), quantity: 2 },
    params: {},
  });
  assert.equal(result.nextError?.statusCode, 409);
  assert.match(result.nextError.message, /another request/i);
  assert.equal(attempts, 5, "retry loop must be bounded");
  assert.equal(cart3.items.length, 1);

  // 4. Unique userId race: Cart.create loses to a concurrent creation, then
  //    retries against the cart the competing request created.
  installCartMock([]);
  const realCreate = Cart.create;
  let createCalls = 0;
  Cart.create = async (payload) => {
    createCalls += 1;
    if (createCalls === 1) {
      await realCreate({
        ...payload,
        items: [{ productId: productA._id, quantity: 1 }],
      });
      throw duplicateKeyError("userId");
    }
    return realCreate(payload);
  };

  result = await invoke(addCartItem, {
    user,
    body: { productId: String(productB._id), quantity: 1 },
    params: {},
  });
  assert.equal(result.nextError, undefined);
  assert.equal(result.res.statusCode, 200);
  assert.equal(createCalls, 1);
  assert.deepEqual(
    result.res.body.data.cart.items.map((item) => item.productId),
    [String(productA._id), String(productB._id)]
  );
  assert.equal(result.res.body.data.cart.storeId, String(store._id));
  assert.equal(productA.stock, 5);
  assert.equal(productB.stock, 5);
});




