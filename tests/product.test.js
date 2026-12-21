import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import app from "../src/app.js";
import Product, { slugifyProductName } from "../src/models/Product.js";
import Store from "../src/models/Store.js";
import User from "../src/models/User.js";
import {
  createMyStoreProduct,
  createProductAdmin,
  deactivateMyStoreProduct,
  deactivateProductAdmin,
  getProductById,
  listMyStoreProducts,
  listProducts,
  updateMyStoreProduct,
  updateProductAdmin,
} from "../src/controllers/productController.js";
import { signAccessToken } from "../src/lib/jwt.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const originals = {
  productFind: Product.find,
  productCountDocuments: Product.countDocuments,
  productFindById: Product.findById,
  productSave: Product.prototype.save,
  storeFindById: Store.findById,
  storeDistinct: Store.distinct,
  userFindById: User.findById,
};

test.afterEach(() => {
  Product.find = originals.productFind;
  Product.countDocuments = originals.productCountDocuments;
  Product.findById = originals.productFindById;
  Product.prototype.save = originals.productSave;
  Store.findById = originals.storeFindById;
  Store.distinct = originals.storeDistinct;
  User.findById = originals.userFindById;
});

// ---------------------------------------------------------------------------
// Test data and helper utilities
// ---------------------------------------------------------------------------

function oid() {
  return new mongoose.Types.ObjectId();
}

function validProductBody(overrides = {}) {
  return {
    name: "Organic Bananas",
    slug: "organic-bananas",
    description: "Fresh organic bananas sourced from local farms.",
    price: 120,
    discountPrice: 100,
    category: "Fresh Fruits",
    brand: "Green Basket",
    images: ["https://example.com/images/bananas.jpg"],
    stock: 25,
    unit: "dozen",
    ...overrides,
  };
}

function makeProductDoc(storeId, overrides = {}) {
  return new Product({
    ...validProductBody(),
    storeId: storeId ?? oid(),
    ...overrides,
  });
}

function makeStore(overrides = {}) {
  const suffix = Math.random().toString(36).slice(2, 8);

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

async function validateProductDocument(doc) {
  try {
    await doc.validate();
    return null;
  } catch (error) {
    return error;
  }
}

async function validateProductOverrides(overrides = {}) {
  return validateProductDocument(makeProductDoc(oid(), overrides));
}

function matchesProductFilter(product, filter = {}) {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === "$text") {
      const terms = String(expected?.$search ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const haystack = [product.name, product.description, product.brand]
        .filter((value) => typeof value === "string")
        .join(" ")
        .toLowerCase();

      if (!terms.every((term) => haystack.includes(term))) {
        return false;
      }
      continue;
    }

    if (key === "storeId") {
      if (
        expected &&
        typeof expected === "object" &&
        Array.isArray(expected.$in)
      ) {
        if (!expected.$in.map(String).includes(String(product.storeId))) {
          return false;
        }
        continue;
      }

      if (String(product.storeId) !== String(expected)) {
        return false;
      }
      continue;
    }

    if (key === "isActive") {
      if (Boolean(product.isActive) !== Boolean(expected)) {
        return false;
      }
      continue;
    }

    if (String(product[key]) !== String(expected)) {
      return false;
    }
  }

  return true;
}

function compareProducts(sort = {}) {
  const entries = Object.entries(sort);

  return (left, right) => {
    for (const [field, direction] of entries) {
      const leftValue = left[field];
      const rightValue = right[field];

      if (leftValue === rightValue) continue;
      if (leftValue === undefined) return 1;
      if (rightValue === undefined) return -1;

      const a = leftValue instanceof Date ? leftValue.getTime() : leftValue;
      const b = rightValue instanceof Date ? rightValue.getTime() : rightValue;

      if (a < b) return -1 * direction;
      if (a > b) return 1 * direction;
    }

    return 0;
  };
}

/**
 * In-memory stand-in for Product.find/countDocuments that understands the
 * filters used by the controller (active flag, store scope, category, $text).
 */
function installProductQueryMock(products) {
  const calls = {
    countFilters: [],
    findFilters: [],
    sorts: [],
    skips: [],
    limits: [],
  };

  Product.countDocuments = async (filter = {}) => {
    calls.countFilters.push(filter);
    return products.filter((product) => matchesProductFilter(product, filter))
      .length;
  };

  Product.find = (filter = {}) => {
    calls.findFilters.push(filter);
    const state = { filter, sort: {}, skip: 0, limit: null };

    const query = {
      sort(sort) {
        state.sort = sort;
        calls.sorts.push(sort);
        return query;
      },
      skip(skip) {
        state.skip = skip;
        calls.skips.push(skip);
        return query;
      },
      limit(limit) {
        state.limit = limit;
        calls.limits.push(limit);

        let result = products.filter((product) =>
          matchesProductFilter(product, state.filter)
        );
        result = [...result].sort(compareProducts(state.sort));
        if (state.skip) result = result.slice(state.skip);
        if (state.limit !== null) result = result.slice(0, state.limit);
        return Promise.resolve(result);
      },
    };

    return query;
  };

  return calls;
}

function installProductFindById(products) {
  const byId = new Map(products.map((product) => [String(product._id), product]));
  const calls = [];

  Product.findById = async (id) => {
    calls.push(String(id));
    return byId.get(String(id)) ?? null;
  };

  return calls;
}

function installSaveCapture() {
  const saved = [];
  Product.prototype.save = async function () {
    saved.push(this);
    return this;
  };
  return saved;
}

/**
 * In-memory stand-in for Store.findById/Store.distinct used by the product
 * controller to verify store existence, activation, and manager ownership.
 */
function installStoreMocks(stores) {
  const byId = new Map(stores.map((store) => [String(store._id), store]));
  const calls = { findById: [], distinct: [] };

  Store.findById = async (id) => {
    calls.findById.push(String(id));
    return byId.get(String(id)) ?? null;
  };

  Store.distinct = async (field, filter = {}) => {
    calls.distinct.push({ field, filter });
    return stores
      .filter((store) =>
        Object.entries(filter).every(([key, value]) => store[key] === value)
      )
      .map((store) => store._id);
  };

  return calls;
}

// ---------------------------------------------------------------------------
// Product model
// ---------------------------------------------------------------------------

test("Product schema defines Store reference, unique slug, timestamps, and useful indexes", () => {
  assert.equal(Product.schema.path("slug").options.unique, true);
  assert.equal(Product.schema.path("storeId").options.ref, "Store");
  assert.equal(Product.schema.path("storeId").options.required[0], true);
  assert.equal(Product.schema.path("isActive").defaultValue, true);
  assert.equal(Product.schema.path("isFeatured").defaultValue, false);
  assert.equal(Product.schema.options.timestamps, true);

  const indexes = Product.schema.indexes();

  assert.ok(
    indexes.some(
      ([keys, options]) => keys.slug === 1 && options.unique === true
    ),
    "expected a unique slug index"
  );
  assert.ok(
    indexes.some(
      ([keys]) =>
        keys.storeId === 1 && keys.isActive === 1 && keys.createdAt === -1
    ),
    "expected a store-based product index"
  );
  assert.ok(
    indexes.some(([keys]) => keys.isActive === 1 && keys.createdAt === -1),
    "expected an active products index"
  );
  assert.ok(
    indexes.some(
      ([keys]) =>
        keys.isActive === 1 && keys.category === 1 && keys.createdAt === -1
    ),
    "expected an active category index"
  );

  const textIndex = indexes.find(([keys]) =>
    Object.values(keys).includes("text")
  );
  assert.ok(textIndex, "expected a text index for product search");
  assert.deepEqual(textIndex[0], {
    name: "text",
    description: "text",
    brand: "text",
  });
  assert.equal(textIndex[1].weights.name, 10);
});

test("Product model generates slugs, normalizes text fields, and applies defaults", async () => {
  const storeId = oid();
  const doc = new Product({
    name: "Organic Bananas (Bunch)",
    description: "Fresh organic bananas sourced from local farms.",
    price: 120,
    discountPrice: 100,
    category: "  Fresh   Fruits ",
    brand: "  Green Basket ",
    images: [" https://example.com/images/banana.jpg "],
    stock: 10,
    unit: "  Kg ",
    storeId,
  });

  await doc.validate();

  assert.equal(doc.slug, "organic-bananas-bunch");
  assert.equal(doc.category, "fresh fruits");
  assert.equal(doc.brand, "Green Basket");
  assert.equal(doc.unit, "kg");
  assert.deepEqual([...doc.images], ["https://example.com/images/banana.jpg"]);
  assert.equal(String(doc.storeId), String(storeId));
  assert.equal(doc.isActive, true);
  assert.equal(doc.isFeatured, false);

  assert.equal(slugifyProductName("  Café Crème  Bananas! "), "cafe-creme-bananas");
  assert.equal(slugifyProductName(""), "");
  assert.equal(slugifyProductName(null), "");

  const minimal = new Product({
    name: "Green Tea",
    description: "Light and refreshing green tea leaves.",
    price: 50,
    category: "Beverages",
    stock: 0,
    unit: "pack",
    storeId: oid(),
  });
  await minimal.validate();

  assert.equal(minimal.slug, "green-tea");
  assert.equal(minimal.discountPrice, null);
  assert.equal(minimal.brand, null);
  assert.deepEqual([...minimal.images], []);
  assert.equal(minimal.stock, 0);

  const blankBrand = makeProductDoc(oid(), { brand: "   " });
  await blankBrand.validate();
  assert.equal(blankBrand.brand, null);
});

test("Product model requires all mandatory fields", async () => {
  const error = await validateProductDocument(new Product({}));
  assert.ok(error, "empty product should fail validation");

  for (const path of [
    "name",
    "slug",
    "description",
    "price",
    "category",
    "stock",
    "unit",
    "storeId",
  ]) {
    assert.ok(error.errors[path], `expected validation error for ${path}`);
  }
});

test("Product model rejects invalid field formats and lengths", async () => {
  const error = await validateProductOverrides({
    name: "A",
    slug: "Invalid Slug",
    description: "short",
    price: 0,
    discountPrice: 0,
    category: "x",
    brand: "x".repeat(101),
    images: ["ftp://example.com/image.jpg"],
    stock: 1.5,
    unit: "kg!",
  });

  assert.ok(error);
  for (const path of [
    "name",
    "slug",
    "description",
    "price",
    "discountPrice",
    "category",
    "brand",
    "images",
    "stock",
    "unit",
  ]) {
    assert.ok(error.errors[path], `expected validation error for ${path}`);
  }
});

test("Product model enforces positive pricing and discount lower than price", async () => {
  for (const discountPrice of [120, 150, 0, -5]) {
    const error = await validateProductOverrides({ discountPrice });
    assert.ok(
      error?.errors?.discountPrice,
      `expected discountPrice ${discountPrice} to be rejected`
    );
  }

  const equalDiscount = await validateProductOverrides({
    price: 100,
    discountPrice: 100,
  });
  assert.ok(equalDiscount?.errors?.discountPrice);

  for (const price of [0, -10, "free"]) {
    const error = await validateProductOverrides({ price });
    assert.ok(error?.errors?.price, `expected price ${price} to be rejected`);
  }

  const noDiscount = await validateProductOverrides({ discountPrice: null });
  assert.equal(noDiscount, null);

  const validDiscount = await validateProductOverrides({
    price: 100,
    discountPrice: 99,
  });
  assert.equal(validDiscount, null);

  const { price: _omittedPrice, ...withoutPrice } = validProductBody();
  const missingPrice = await validateProductDocument(
    new Product({ ...withoutPrice, storeId: oid() })
  );
  assert.ok(missingPrice?.errors?.price);
});

test("Product model validates stock as a non-negative integer", async () => {
  for (const stock of [0, 1, 250]) {
    assert.equal(await validateProductOverrides({ stock }), null);
  }

  for (const stock of [-1, -0.5, 1.5, 3.2]) {
    const error = await validateProductOverrides({ stock });
    assert.ok(error?.errors?.stock, `expected stock ${stock} to be rejected`);
  }

  const { stock: _omittedStock, ...withoutStock } = validProductBody();
  const missingStock = await validateProductDocument(
    new Product({ ...withoutStock, storeId: oid() })
  );
  assert.ok(missingStock?.errors?.stock);
});

test("Product model validates image URLs and bounds", async () => {
  const invalidCases = [
    ["ftp://example.com/image.jpg"],
    ["javascript:alert(1)"],
    ["not-a-url"],
    [""],
    ["https://example.com/a.jpg", "http://"],
    Array.from({ length: 11 }, (_, index) => `https://example.com/${index}.jpg`),
    [`https://example.com/${"a".repeat(2048)}`],
  ];

  for (const images of invalidCases) {
    const error = await validateProductOverrides({ images });
    assert.ok(error?.errors?.images, `expected invalid images to be rejected`);
  }

  assert.equal(await validateProductOverrides({ images: [] }), null);
  assert.equal(
    await validateProductOverrides({
      images: ["https://example.com/a.jpg", "http://example.com/b.png"],
    }),
    null
  );
});

test("Product model validates the Store reference", async () => {
  const schemaError = await validateProductOverrides({ storeId: "bad" });
  assert.ok(schemaError?.errors?.storeId);

  const { storeId: _omittedStoreId, ...withoutStore } = validProductBody();
  const missingStore = await validateProductDocument(
    new Product(withoutStore)
  );
  assert.ok(missingStore?.errors?.storeId);

  const validStore = await validateProductOverrides({ storeId: oid() });
  assert.equal(validStore, null);
});

test("Product public JSON omits internal fields and exposes safe values", () => {
  const storeId = oid();
  const product = makeProductDoc(storeId, {
    discountPrice: null,
    brand: null,
  });
  product.createdAt = new Date("2024-01-01T00:00:00.000Z");
  product.updatedAt = new Date("2024-01-02T00:00:00.000Z");
  product.__v = 3;

  const json = product.toPublicJSON();

  assert.deepEqual(Object.keys(json).sort(), [
    "brand",
    "category",
    "createdAt",
    "description",
    "discountPrice",
    "id",
    "images",
    "isActive",
    "isFeatured",
    "name",
    "price",
    "slug",
    "stock",
    "storeId",
    "unit",
    "updatedAt",
  ]);
  assert.equal(json.id, String(product._id));
  assert.equal(json.storeId, String(storeId));
  assert.equal(json.discountPrice, null);
  assert.equal(json.brand, null);
  assert.deepEqual(json.images, ["https://example.com/images/bananas.jpg"]);
  assert.equal(json.__v, undefined);
  assert.equal(json._id, undefined);

  const serialized = JSON.parse(JSON.stringify(product));
  assert.equal(serialized.__v, undefined);
  assert.equal(serialized.price, 120);
});

// ---------------------------------------------------------------------------
// Public reads
// ---------------------------------------------------------------------------

function buildPublicFixture() {
  const activeA = makeStore();
  const activeB = makeStore();
  const inactiveStore = makeStore({ isActive: false });

  const products = [
    makeProductDoc(activeA._id, {
      slug: "organic-banana",
      name: "Organic Banana",
      description: "Sweet yellow bananas.",
      price: 50,
      discountPrice: null,
      category: "Fresh Fruits",
    }),
    makeProductDoc(activeA._id, {
      slug: "banana-bread",
      name: "Banana Bread",
      description: "Fresh baked banana bread.",
      price: 80,
      discountPrice: 70,
      category: "Bakery",
    }),
    makeProductDoc(activeA._id, {
      slug: "green-apple",
      name: "Green Apple",
      description: "Crisp green apples.",
      price: 30,
      discountPrice: null,
      category: "Fresh Fruits",
    }),
    makeProductDoc(activeB._id, {
      slug: "banana-milk",
      name: "Banana Milk",
      description: "Banana flavored milk.",
      price: 60,
      discountPrice: null,
      category: "Dairy",
    }),
    makeProductDoc(activeA._id, {
      slug: "inactive-banana",
      name: "Inactive Banana",
      description: "Hidden inactive banana.",
      price: 20,
      discountPrice: null,
      category: "Fresh Fruits",
      isActive: false,
    }),
    makeProductDoc(inactiveStore._id, {
      slug: "hidden-store-banana",
      name: "Hidden Store Banana",
      description: "Product in inactive store.",
      price: 40,
      discountPrice: null,
      category: "Fresh Fruits",
    }),
  ];

  return {
    activeA,
    activeB,
    inactiveStore,
    products,
    p1: products[0],
    p2: products[1],
    p3: products[2],
    p4: products[3],
    p5: products[4],
    p6: products[5],
  };
}

test("public listing returns only active products from active stores with pagination metadata", async () => {
  const { activeA, activeB, inactiveStore, products, p1, p2, p3, p4 } =
    buildPublicFixture();
  const storeCalls = installStoreMocks([activeA, activeB, inactiveStore]);
  const calls = installProductQueryMock(products);

  const { res, nextError } = await invoke(listProducts, { query: {} });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.deepEqual(
    res.body.data.products.map((product) => product.id).sort(),
    [p1, p2, p3, p4].map((product) => String(product._id)).sort()
  );
  assert.deepEqual(res.body.data.pagination, {
    page: 1,
    limit: 12,
    total: 4,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });

  const expectedFilter = {
    isActive: true,
    storeId: { $in: [String(activeA._id), String(activeB._id)] },
  };
  assert.deepEqual(calls.findFilters[0], expectedFilter);
  assert.deepEqual(calls.countFilters[0], expectedFilter);
  assert.deepEqual(calls.sorts[0], { createdAt: -1 });
  assert.deepEqual(calls.skips, [0]);
  assert.deepEqual(calls.limits, [12]);

  assert.equal(storeCalls.distinct.length, 1);
  assert.deepEqual(storeCalls.distinct[0], {
    field: "_id",
    filter: { isActive: true },
  });
  assert.equal(storeCalls.findById.length, 0);

  const serialized = res.body.data.products[0];
  assert.equal(typeof serialized.storeId, "string");
  assert.equal(serialized.__v, undefined);
  assert.equal(serialized._id, undefined);
});

test("public listing paginates, sorts, searches, and filters category and store", async () => {
  const {
    activeA,
    activeB,
    inactiveStore,
    products,
    p1,
    p2,
    p4,
  } = buildPublicFixture();
  const storeCalls = installStoreMocks([activeA, activeB, inactiveStore]);
  const calls = installProductQueryMock(products);
  const activeStoreFilter = {
    $in: [String(activeA._id), String(activeB._id)],
  };

  const paginated = await invoke(listProducts, {
    query: { page: "2", limit: "2", sort: "price_asc" },
  });
  assert.equal(paginated.nextError, undefined);
  assert.equal(paginated.res.statusCode, 200);
  assert.deepEqual(
    paginated.res.body.data.products.map((product) => product.id),
    [String(p4._id), String(p2._id)]
  );
  assert.deepEqual(paginated.res.body.data.pagination, {
    page: 2,
    limit: 2,
    total: 4,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });
  assert.deepEqual(calls.sorts[0], { price: 1, createdAt: -1 });
  assert.deepEqual(calls.skips, [2]);
  assert.deepEqual(calls.limits, [2]);

  const searched = await invoke(listProducts, {
    query: { search: "  banana ", category: "  Fresh   Fruits " },
  });
  assert.equal(searched.nextError, undefined);
  assert.equal(searched.res.statusCode, 200);
  assert.deepEqual(
    searched.res.body.data.products.map((product) => product.id),
    [String(p1._id)]
  );
  assert.deepEqual(calls.findFilters[1], {
    isActive: true,
    storeId: activeStoreFilter,
    category: "fresh fruits",
    $text: { $search: "banana" },
  });
  assert.equal(searched.res.body.data.pagination.total, 1);

  const storeScoped = await invoke(listProducts, {
    query: { storeId: String(activeB._id), sort: "name_asc" },
  });
  assert.equal(storeScoped.nextError, undefined);
  assert.equal(storeScoped.res.statusCode, 200);
  assert.deepEqual(
    storeScoped.res.body.data.products.map((product) => product.id),
    [String(p4._id)]
  );
  assert.deepEqual(calls.findFilters[2], {
    isActive: true,
    storeId: String(activeB._id),
  });
  assert.deepEqual(calls.sorts[2], { name: 1 });
  assert.equal(storeCalls.findById.length, 1);

  const featuredFirst = await invoke(listProducts, {
    query: { sort: "featured", limit: "1" },
  });
  assert.equal(featuredFirst.nextError, undefined);
  assert.deepEqual(calls.sorts.at(-1), { isFeatured: -1, createdAt: -1 });
  assert.equal(featuredFirst.res.body.data.pagination.limit, 1);

  const countsBefore = calls.countFilters.length;
  const findsBefore = calls.findFilters.length;
  const hiddenStore = await invoke(listProducts, {
    query: { storeId: String(inactiveStore._id), page: "2", limit: "5" },
  });
  assert.equal(hiddenStore.nextError, undefined);
  assert.equal(hiddenStore.res.statusCode, 200);
  assert.deepEqual(hiddenStore.res.body.data.products, []);
  assert.deepEqual(hiddenStore.res.body.data.pagination, {
    page: 2,
    limit: 5,
    total: 0,
    totalPages: 0,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.equal(calls.countFilters.length, countsBefore);
  assert.equal(calls.findFilters.length, findsBefore);

  const missingStore = await invoke(listProducts, {
    query: { storeId: String(oid()) },
  });
  assert.equal(missingStore.nextError, undefined);
  assert.deepEqual(missingStore.res.body.data.products, []);
  assert.equal(missingStore.res.body.data.pagination.total, 0);
});

test("public listing returns an empty page when no active store exists", async () => {
  const inactiveStore = makeStore({ isActive: false });
  const storeCalls = installStoreMocks([inactiveStore]);
  const calls = installProductQueryMock([
    makeProductDoc(inactiveStore._id, { slug: "orphaned-product" }),
  ]);

  const { res, nextError } = await invoke(listProducts, { query: {} });

  assert.equal(nextError, undefined);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data.products, []);
  assert.deepEqual(res.body.data.pagination, {
    page: 1,
    limit: 12,
    total: 0,
    totalPages: 0,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.equal(calls.countFilters.length, 0);
  assert.equal(calls.findFilters.length, 0);
  assert.equal(storeCalls.distinct.length, 1);
});

test("public listing rejects invalid pagination, filters, sort, and storeId", async () => {
  const { activeA, activeB, inactiveStore, products } = buildPublicFixture();
  const invalidQueries = [
    { page: "0" },
    { page: "-1" },
    { page: "abc" },
    { page: "1.5" },
    { page: "1000001" },
    { limit: "0" },
    { limit: "61" },
    { limit: "abc" },
    { search: "x".repeat(101) },
    { category: "x".repeat(61) },
    { sort: "bogus" },
    { storeId: "not-an-object-id" },
    { storeId: "x".repeat(24) },
    { page: ["1", "2"] },
    { category: ["fruits"] },
  ];

  for (const query of invalidQueries) {
    const storeCalls = installStoreMocks([activeA, activeB, inactiveStore]);
    const calls = installProductQueryMock(products);
    const { nextError } = await invoke(listProducts, { query });

    assert.ok(nextError, `expected error for ${JSON.stringify(query)}`);
    assert.equal(
      nextError.statusCode,
      400,
      `expected 400 for ${JSON.stringify(query)}`
    );
    assert.equal(calls.countFilters.length, 0);
    assert.equal(calls.findFilters.length, 0);
    assert.equal(storeCalls.findById.length, 0);
    assert.equal(storeCalls.distinct.length, 0);
  }

  installStoreMocks([activeA, activeB, inactiveStore]);
  installProductQueryMock(products);
  const blankFilters = await invoke(listProducts, {
    query: { search: "   ", category: "  " },
  });
  assert.equal(blankFilters.nextError, undefined);
  assert.equal(blankFilters.res.body.data.products.length, 4);

  const boundary = await invoke(listProducts, {
    query: { limit: "60", page: "1000000" },
  });
  assert.equal(boundary.nextError, undefined);
  assert.equal(boundary.res.statusCode, 200);
  assert.deepEqual(boundary.res.body.data.products, []);
  assert.deepEqual(boundary.res.body.data.pagination, {
    page: 1000000,
    limit: 60,
    total: 4,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: true,
  });
});

test("public detail returns only active products belonging to active stores", async () => {
  const activeStore = makeStore();
  const inactiveStore = makeStore({ isActive: false });
  const activeProduct = makeProductDoc(activeStore._id, {
    slug: "active-product",
  });
  const inactiveProduct = makeProductDoc(activeStore._id, {
    slug: "inactive-product",
    isActive: false,
  });
  const hiddenProduct = makeProductDoc(inactiveStore._id, {
    slug: "hidden-product",
  });

  installStoreMocks([activeStore, inactiveStore]);
  const findCalls = installProductFindById([
    activeProduct,
    inactiveProduct,
    hiddenProduct,
  ]);

  const found = await invoke(getProductById, {
    params: { id: String(activeProduct._id) },
  });
  assert.equal(found.nextError, undefined);
  assert.equal(found.res.statusCode, 200);
  assert.equal(found.res.body.success, true);
  assert.equal(found.res.body.data.product.id, String(activeProduct._id));
  assert.equal(found.res.body.data.product.storeId, String(activeStore._id));

  for (const [label, id] of [
    ["inactive product", inactiveProduct._id],
    ["product in inactive store", hiddenProduct._id],
    ["missing product", oid()],
  ]) {
    const result = await invoke(getProductById, {
      params: { id: String(id) },
    });
    assert.equal(result.nextError?.statusCode, 404, label);
    assert.equal(result.res.statusCode, 0, label);
  }

  const callsBefore = findCalls.length;
  for (const badId of ["bad-id", "", "123", undefined]) {
    const result = await invoke(getProductById, { params: { id: badId } });
    assert.equal(
      result.nextError?.statusCode,
      400,
      `expected 400 for ${String(badId)}`
    );
  }
  assert.equal(findCalls.length, callsBefore);
});

// ---------------------------------------------------------------------------
// Store Manager operations
// ---------------------------------------------------------------------------

test("manager listing returns only own-store products with filters and pagination", async () => {
  const managerId = oid();
  const storeA = makeStore({ managerId });
  const storeB = makeStore();
  const managerUser = {
    id: String(managerId),
    assignedStoreId: String(storeA._id),
  };

  const own1 = makeProductDoc(storeA._id, {
    slug: "own-banana",
    name: "Organic Banana",
    description: "Fresh organic bananas.",
    price: 50,
    discountPrice: null,
    category: "Fresh Fruits",
  });
  const own2 = makeProductDoc(storeA._id, {
    slug: "own-chips",
    name: "Banana Chips",
    description: "Crunchy banana chips.",
    price: 30,
    discountPrice: null,
    category: "Snacks",
  });
  const own3 = makeProductDoc(storeA._id, {
    slug: "own-green-bananas",
    name: "Green Bananas",
    description: "Unripe green bananas.",
    price: 40,
    discountPrice: null,
    category: "Fresh Fruits",
    isActive: false,
  });
  const other = makeProductDoc(storeB._id, {
    slug: "other-banana",
    name: "Other Banana",
    description: "Other store banana.",
    price: 10,
    discountPrice: null,
    category: "Fresh Fruits",
  });

  const storeCalls = installStoreMocks([storeA, storeB]);
  const calls = installProductQueryMock([own1, own2, own3, other]);

  const listed = await invoke(listMyStoreProducts, {
    user: managerUser,
    storeId: String(storeA._id),
    query: {},
  });
  assert.equal(listed.nextError, undefined);
  assert.equal(listed.res.statusCode, 200);
  assert.deepEqual(
    listed.res.body.data.products.map((product) => product.id).sort(),
    [own1, own2, own3].map((product) => String(product._id)).sort()
  );
  assert.deepEqual(listed.res.body.data.pagination, {
    page: 1,
    limit: 12,
    total: 3,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.deepEqual(calls.findFilters[0], { storeId: String(storeA._id) });
  assert.deepEqual(calls.countFilters[0], { storeId: String(storeA._id) });

  const filtered = await invoke(listMyStoreProducts, {
    user: managerUser,
    query: {
      page: "2",
      limit: "1",
      sort: "price_asc",
      category: "Fresh Fruits",
      search: "banana",
    },
  });
  assert.equal(filtered.nextError, undefined);
  assert.equal(filtered.res.statusCode, 200);
  assert.deepEqual(
    filtered.res.body.data.products.map((product) => product.id),
    [String(own1._id)]
  );
  assert.deepEqual(calls.findFilters[1], {
    storeId: String(storeA._id),
    category: "fresh fruits",
    $text: { $search: "banana" },
  });
  assert.deepEqual(calls.sorts[1], { price: 1, createdAt: -1 });
  assert.deepEqual(calls.skips[1], 1);
  assert.deepEqual(calls.limits[1], 1);
  assert.deepEqual(filtered.res.body.data.pagination, {
    page: 2,
    limit: 1,
    total: 2,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });

  const storeLookupsBefore = storeCalls.findById.length;
  const countsBefore = calls.countFilters.length;
  const findsBefore = calls.findFilters.length;

  const unassigned = await invoke(listMyStoreProducts, {
    user: { id: String(managerId), assignedStoreId: null },
    query: {},
  });
  assert.equal(unassigned.nextError?.statusCode, 403);

  const missingStore = await invoke(listMyStoreProducts, {
    user: { id: String(managerId), assignedStoreId: String(oid()) },
    query: {},
  });
  assert.equal(missingStore.nextError?.statusCode, 404);

  const mismatch = await invoke(listMyStoreProducts, {
    user: { id: String(oid()), assignedStoreId: String(storeA._id) },
    query: {},
  });
  assert.equal(mismatch.nextError?.statusCode, 403);

  const badQuery = await invoke(listMyStoreProducts, {
    user: managerUser,
    query: { page: "0" },
  });
  assert.equal(badQuery.nextError?.statusCode, 400);

  assert.equal(calls.countFilters.length, countsBefore);
  assert.equal(calls.findFilters.length, findsBefore);
  assert.ok(storeCalls.findById.length > storeLookupsBefore);
});

test("manager creates products only for their own active store and cannot set privileged fields", async () => {
  const managerId = oid();
  const store = makeStore({ managerId });
  const otherStore = makeStore();
  const managerUser = {
    id: String(managerId),
    assignedStoreId: String(store._id),
  };

  installStoreMocks([store, otherStore]);
  const saved = installSaveCapture();

  const { slug: _omittedSlug, ...payload } = validProductBody({
    name: "Organic Bananas (Bunch)",
    category: "  Fresh   Fruits ",
    brand: "  Green Basket ",
    unit: "  Kg ",
    images: [" https://example.com/images/bunch.jpg "],
  });

  const created = await invoke(createMyStoreProduct, {
    user: managerUser,
    storeId: String(store._id),
    body: { ...payload, ownerId: String(oid()) },
  });

  assert.equal(created.nextError, undefined);
  assert.equal(created.res.statusCode, 201);
  assert.equal(created.res.body.success, true);
  assert.equal(created.res.body.message, "Product created successfully.");
  assert.equal(saved.length, 1);

  const createdDoc = saved[0];
  assert.equal(String(createdDoc.storeId), String(store._id));
  assert.equal(createdDoc.slug, "organic-bananas-bunch");
  assert.equal(createdDoc.category, "fresh fruits");
  assert.equal(createdDoc.brand, "Green Basket");
  assert.equal(createdDoc.unit, "kg");
  assert.deepEqual([...createdDoc.images], [
    "https://example.com/images/bunch.jpg",
  ]);
  assert.equal(createdDoc.isActive, true);
  assert.equal(createdDoc.isFeatured, false);
  assert.equal(createdDoc.ownerId, undefined);
  assert.equal(created.res.body.data.product.id, String(createdDoc._id));
  assert.equal(created.res.body.data.product.storeId, String(store._id));
  assert.equal(created.res.body.data.product.ownerId, undefined);
  assert.equal(created.res.body.data.product.isActive, true);
  assert.equal(created.res.body.data.product.isFeatured, false);

  const forbiddenEntries = [
    ["storeId", String(store._id)],
    ["storeId", String(otherStore._id)],
    ["isActive", false],
    ["isFeatured", true],
    ["role", "admin"],
    ["assignedStoreId", String(oid())],
    ["managerId", String(oid())],
    ["_id", String(oid())],
    ["id", String(oid())],
    ["createdAt", new Date().toISOString()],
    ["updatedAt", new Date().toISOString()],
  ];

  for (const [field, value] of forbiddenEntries) {
    const { nextError } = await invoke(createMyStoreProduct, {
      user: managerUser,
      body: { name: "Escalation Attempt", [field]: value },
    });
    assert.equal(nextError?.statusCode, 403, `expected 403 for ${field}`);
    assert.equal(saved.length, 1, `product must not save for ${field}`);
  }

  const inactiveManagerId = oid();
  const inactiveStore = makeStore({
    managerId: inactiveManagerId,
    isActive: false,
  });
  installStoreMocks([inactiveStore]);

  const inactiveResult = await invoke(createMyStoreProduct, {
    user: {
      id: String(inactiveManagerId),
      assignedStoreId: String(inactiveStore._id),
    },
    body: validProductBody({ slug: "inactive-store-product" }),
  });
  assert.equal(inactiveResult.nextError?.statusCode, 403);
  assert.match(inactiveResult.nextError.message, /inactive/i);
  assert.equal(saved.length, 1);

  const unassigned = await invoke(createMyStoreProduct, {
    user: { id: String(managerId), assignedStoreId: null },
    body: validProductBody({ slug: "unassigned-product" }),
  });
  assert.equal(unassigned.nextError?.statusCode, 403);
  assert.equal(saved.length, 1);

  const missingStore = await invoke(createMyStoreProduct, {
    user: { id: String(managerId), assignedStoreId: String(oid()) },
    body: validProductBody({ slug: "missing-store-product" }),
  });
  assert.equal(missingStore.nextError?.statusCode, 404);

  installStoreMocks([store]);
  const mismatch = await invoke(createMyStoreProduct, {
    user: { id: String(oid()), assignedStoreId: String(store._id) },
    body: validProductBody({ slug: "mismatch-product" }),
  });
  assert.equal(mismatch.nextError?.statusCode, 403);
  assert.equal(saved.length, 1);

  const invalidOverrides = [
    { name: "A" },
    { description: "short" },
    { category: "x" },
    { price: 0 },
    { price: -5 },
    { discountPrice: 120 },
    { discountPrice: 150 },
    { stock: -1 },
    { stock: 1.5 },
    { images: ["javascript:alert(1)"] },
    { unit: "kg!" },
    { slug: "Invalid Slug" },
  ];

  for (const overrides of invalidOverrides) {
    const { nextError } = await invoke(createMyStoreProduct, {
      user: managerUser,
      body: validProductBody(overrides),
    });
    assert.equal(
      nextError?.statusCode,
      400,
      `expected 400 for ${JSON.stringify(overrides)}`
    );
    assert.equal(
      saved.length,
      1,
      `product must not save for ${JSON.stringify(overrides)}`
    );
  }

  const { price: _omittedPrice, ...withoutPrice } = validProductBody();
  const { name: _omittedName, ...withoutName } = validProductBody();

  for (const invalidPayload of [withoutPrice, withoutName]) {
    const { nextError } = await invoke(createMyStoreProduct, {
      user: managerUser,
      body: invalidPayload,
    });
    assert.equal(nextError?.statusCode, 400);
    assert.equal(saved.length, 1);
  }
});

test("manager updates only own-store products and cannot change ownership or privileged fields", async () => {
  const managerId = oid();
  const storeA = makeStore({ managerId });
  const storeB = makeStore();
  const managerUser = {
    id: String(managerId),
    assignedStoreId: String(storeA._id),
  };

  const productA = makeProductDoc(storeA._id, { slug: "own-product" });
  const productB = makeProductDoc(storeB._id, {
    slug: "other-product",
    name: "Other Store Product",
  });

  installStoreMocks([storeA, storeB]);
  const findCalls = installProductFindById([productA, productB]);
  const saved = installSaveCapture();

  const updated = await invoke(updateMyStoreProduct, {
    params: { id: String(productA._id) },
    user: managerUser,
    body: {
      name: "Updated Organic Bananas",
      slug: "updated-organic-bananas",
      price: 150,
      discountPrice: 120,
      stock: 30,
      images: ["https://example.com/images/updated.jpg"],
      category: " Fresh   Fruits ",
    },
  });

  assert.equal(updated.nextError, undefined);
  assert.equal(updated.res.statusCode, 200);
  assert.equal(updated.res.body.message, "Product updated successfully.");
  assert.equal(saved.length, 1);
  assert.equal(productA.name, "Updated Organic Bananas");
  assert.equal(productA.slug, "updated-organic-bananas");
  assert.equal(productA.price, 150);
  assert.equal(productA.discountPrice, 120);
  assert.equal(productA.stock, 30);
  assert.equal(productA.category, "fresh fruits");
  assert.equal(String(productA.storeId), String(storeA._id));
  assert.equal(productA.isActive, true);
  assert.equal(productA.isFeatured, false);
  assert.equal(updated.res.body.data.product.name, "Updated Organic Bananas");

  const crossStore = await invoke(updateMyStoreProduct, {
    params: { id: String(productB._id) },
    user: managerUser,
    body: { name: "Hijacked Other Product" },
  });
  assert.equal(crossStore.nextError?.statusCode, 403);
  assert.equal(productB.name, "Other Store Product");
  assert.equal(saved.length, 1);

  const forbiddenEntries = [
    ["storeId", String(storeB._id)],
    ["storeId", String(storeA._id)],
    ["isActive", false],
    ["isFeatured", true],
    ["role", "admin"],
    ["assignedStoreId", String(oid())],
    ["managerId", String(oid())],
    ["_id", String(oid())],
    ["id", String(oid())],
    ["createdAt", new Date().toISOString()],
    ["updatedAt", new Date().toISOString()],
  ];

  for (const [field, value] of forbiddenEntries) {
    const { nextError } = await invoke(updateMyStoreProduct, {
      params: { id: String(productA._id) },
      user: managerUser,
      body: { name: "Should Never Apply", [field]: value },
    });
    assert.equal(nextError?.statusCode, 403, `expected 403 for ${field}`);
    assert.equal(saved.length, 1, `product must not save for ${field}`);
  }
  assert.equal(productA.name, "Updated Organic Bananas");
  assert.equal(String(productA.storeId), String(storeA._id));
  assert.equal(productA.isActive, true);
  assert.equal(productA.isFeatured, false);

  const findCallsBefore = findCalls.length;

  const badId = await invoke(updateMyStoreProduct, {
    params: { id: "not-an-object-id" },
    user: managerUser,
    body: { name: "Valid Product Name" },
  });
  assert.equal(badId.nextError?.statusCode, 400);
  assert.equal(findCalls.length, findCallsBefore);

  const noFields = await invoke(updateMyStoreProduct, {
    params: { id: String(productA._id) },
    user: managerUser,
    body: { unknownField: "ignored" },
  });
  assert.equal(noFields.nextError?.statusCode, 400);
  assert.equal(findCalls.length, findCallsBefore);

  const missing = await invoke(updateMyStoreProduct, {
    params: { id: String(oid()) },
    user: managerUser,
    body: { name: "Updated Missing Product" },
  });
  assert.equal(missing.nextError?.statusCode, 404);

  const unassigned = await invoke(updateMyStoreProduct, {
    params: { id: String(productA._id) },
    user: { id: String(managerId), assignedStoreId: null },
    body: { name: "Updated Missing Product" },
  });
  assert.equal(unassigned.nextError?.statusCode, 403);

  const mismatch = await invoke(updateMyStoreProduct, {
    params: { id: String(productA._id) },
    user: { id: String(oid()), assignedStoreId: String(storeA._id) },
    body: { name: "Updated Missing Product" },
  });
  assert.equal(mismatch.nextError?.statusCode, 403);

  const invalidOverrides = [
    { name: "A" },
    { price: 0 },
    { price: 50 },
    { discountPrice: 120 },
    { discountPrice: 200 },
    { stock: -1 },
    { stock: 2.5 },
    { images: ["ftp://example.com/bad.jpg"] },
    { unit: "kg!" },
    { slug: "Invalid Slug" },
    { description: "short" },
  ];

  for (const overrides of invalidOverrides) {
    const doc = makeProductDoc(storeA._id, { slug: "fresh-update-product" });
    installProductFindById([doc]);
    const updateSaved = installSaveCapture();

    const { nextError } = await invoke(updateMyStoreProduct, {
      params: { id: String(doc._id) },
      user: managerUser,
      body: overrides,
    });

    assert.equal(
      nextError?.statusCode,
      400,
      `expected 400 for ${JSON.stringify(overrides)}`
    );
    assert.equal(
      updateSaved.length,
      0,
      `product must not save for ${JSON.stringify(overrides)}`
    );
    assert.equal(String(doc.storeId), String(storeA._id));
  }
});

test("manager soft deactivates only own-store products", async () => {
  const managerId = oid();
  const storeA = makeStore({ managerId });
  const storeB = makeStore();
  const managerUser = {
    id: String(managerId),
    assignedStoreId: String(storeA._id),
  };

  const activeOwn = makeProductDoc(storeA._id, { slug: "active-own" });
  const inactiveOwn = makeProductDoc(storeA._id, {
    slug: "inactive-own",
    isActive: false,
  });
  const otherProduct = makeProductDoc(storeB._id, {
    slug: "other-store-product",
  });

  installStoreMocks([storeA, storeB]);
  const findCalls = installProductFindById([
    activeOwn,
    inactiveOwn,
    otherProduct,
  ]);
  const saved = installSaveCapture();

  const deactivated = await invoke(deactivateMyStoreProduct, {
    params: { id: String(activeOwn._id) },
    user: managerUser,
  });
  assert.equal(deactivated.nextError, undefined);
  assert.equal(deactivated.res.statusCode, 200);
  assert.equal(
    deactivated.res.body.message,
    "Product deactivated successfully."
  );
  assert.equal(activeOwn.isActive, false);
  assert.equal(saved.length, 1);
  assert.equal(saved[0], activeOwn);
  assert.equal(deactivated.res.body.data.product.isActive, false);

  const already = await invoke(deactivateMyStoreProduct, {
    params: { id: String(inactiveOwn._id) },
    user: managerUser,
  });
  assert.equal(already.nextError, undefined);
  assert.equal(already.res.statusCode, 200);
  assert.equal(already.res.body.message, "Product is already inactive.");
  assert.equal(saved.length, 1);

  const crossStore = await invoke(deactivateMyStoreProduct, {
    params: { id: String(otherProduct._id) },
    user: managerUser,
  });
  assert.equal(crossStore.nextError?.statusCode, 403);
  assert.equal(otherProduct.isActive, true);
  assert.equal(saved.length, 1);

  const missing = await invoke(deactivateMyStoreProduct, {
    params: { id: String(oid()) },
    user: managerUser,
  });
  assert.equal(missing.nextError?.statusCode, 404);

  const callsBefore = findCalls.length;
  const badId = await invoke(deactivateMyStoreProduct, {
    params: { id: "bad-id" },
    user: managerUser,
  });
  assert.equal(badId.nextError?.statusCode, 400);
  assert.equal(findCalls.length, callsBefore);

  const unassigned = await invoke(deactivateMyStoreProduct, {
    params: { id: String(activeOwn._id) },
    user: { id: String(managerId), assignedStoreId: null },
  });
  assert.equal(unassigned.nextError?.statusCode, 403);

  const mismatch = await invoke(deactivateMyStoreProduct, {
    params: { id: String(activeOwn._id) },
    user: { id: String(oid()), assignedStoreId: String(storeA._id) },
  });
  assert.equal(mismatch.nextError?.statusCode, 403);
  assert.equal(saved.length, 1);
});

// ---------------------------------------------------------------------------
// Admin operations
// ---------------------------------------------------------------------------

test("admin creates products for any active store and rejects invalid store assignments", async () => {
  const storeA = makeStore();
  const storeB = makeStore();
  const inactiveStore = makeStore({ isActive: false });
  const storeCalls = installStoreMocks([storeA, storeB, inactiveStore]);
  const saved = installSaveCapture();

  const { slug: _omittedSlug, ...payload } = validProductBody({
    name: "Admin Coffee Beans",
  });

  const created = await invoke(createProductAdmin, {
    body: {
      ...payload,
      storeId: String(storeA._id),
      isFeatured: true,
      isActive: false,
      role: "admin",
      managerId: String(oid()),
    },
  });

  assert.equal(created.nextError, undefined);
  assert.equal(created.res.statusCode, 201);
  assert.equal(created.res.body.message, "Product created successfully.");
  assert.equal(saved.length, 1);

  const createdDoc = saved[0];
  assert.equal(String(createdDoc.storeId), String(storeA._id));
  assert.equal(createdDoc.slug, "admin-coffee-beans");
  assert.equal(createdDoc.isFeatured, true);
  assert.equal(createdDoc.isActive, true);
  assert.equal(createdDoc.role, undefined);
  assert.equal(createdDoc.managerId, undefined);
  assert.equal(created.res.body.data.product.storeId, String(storeA._id));
  assert.equal(created.res.body.data.product.isFeatured, true);
  assert.equal(created.res.body.data.product.isActive, true);
  assert.equal(storeCalls.findById.length, 1);
  assert.equal(storeCalls.findById[0], String(storeA._id));

  const second = await invoke(createProductAdmin, {
    body: {
      ...validProductBody({ name: "Store B Tea", slug: "store-b-tea" }),
      storeId: String(storeB._id),
    },
  });
  assert.equal(second.nextError, undefined);
  assert.equal(second.res.statusCode, 201);
  assert.equal(saved.length, 2);
  assert.equal(String(saved[1].storeId), String(storeB._id));
  assert.equal(second.res.body.data.product.storeId, String(storeB._id));
  assert.equal(second.res.body.data.product.isFeatured, false);
  assert.equal(second.res.body.data.product.isActive, true);

  const savedBeforeRejections = saved.length;

  const inactiveAssignment = await invoke(createProductAdmin, {
    body: {
      ...validProductBody({ slug: "inactive-store-product" }),
      storeId: String(inactiveStore._id),
    },
  });
  assert.equal(inactiveAssignment.nextError?.statusCode, 400);
  assert.match(inactiveAssignment.nextError.message, /active store/i);
  assert.equal(saved.length, savedBeforeRejections);

  const missingStore = await invoke(createProductAdmin, {
    body: {
      ...validProductBody({ slug: "missing-store-product" }),
      storeId: String(oid()),
    },
  });
  assert.equal(missingStore.nextError?.statusCode, 400);
  assert.equal(saved.length, savedBeforeRejections);

  const storeLookupsBefore = storeCalls.findById.length;

  for (const storeId of [undefined, "", "bad-id", 123, null]) {
    const body = validProductBody({ slug: "invalid-store-product" });
    if (storeId !== undefined) {
      body.storeId = storeId;
    }

    const { nextError } = await invoke(createProductAdmin, { body });
    assert.equal(
      nextError?.statusCode,
      400,
      `expected 400 for storeId ${String(storeId)}`
    );
  }
  assert.equal(storeCalls.findById.length, storeLookupsBefore);
  assert.equal(saved.length, savedBeforeRejections);

  const invalidFeatured = await invoke(createProductAdmin, {
    body: {
      ...validProductBody({ slug: "bad-featured-product" }),
      storeId: String(storeA._id),
      isFeatured: "yes",
    },
  });
  assert.equal(invalidFeatured.nextError?.statusCode, 400);
  assert.equal(storeCalls.findById.length, storeLookupsBefore);
  assert.equal(saved.length, savedBeforeRejections);

  const invalidOverrides = [
    { name: "A" },
    { price: 0 },
    { discountPrice: 150 },
    { stock: -1 },
    { stock: 1.5 },
    { images: ["ftp://example.com/bad.jpg"] },
    { unit: "kg!" },
    { description: "short" },
    { category: "x" },
    { slug: "Invalid Slug" },
  ];

  for (const overrides of invalidOverrides) {
    const { nextError } = await invoke(createProductAdmin, {
      body: {
        ...validProductBody(overrides),
        storeId: String(storeA._id),
      },
    });
    assert.equal(
      nextError?.statusCode,
      400,
      `expected 400 for ${JSON.stringify(overrides)}`
    );
  }
  assert.equal(storeCalls.findById.length, storeLookupsBefore);
  assert.equal(saved.length, savedBeforeRejections);
});

test("admin updates any product, reassigns only to active stores, and controls activation", async () => {
  const storeA = makeStore();
  const storeB = makeStore();
  const inactiveStore = makeStore({ isActive: false });
  installStoreMocks([storeA, storeB, inactiveStore]);

  const findCalls = installProductFindById([]);

  const badId = await invoke(updateProductAdmin, {
    params: { id: "bad" },
    body: { name: "Valid Product Name" },
  });
  assert.equal(badId.nextError?.statusCode, 400);

  const empty = await invoke(updateProductAdmin, {
    params: { id: String(oid()) },
    body: { unknown: true },
  });
  assert.equal(empty.nextError?.statusCode, 400);

  for (const body of [
    { isActive: "true" },
    { isActive: 1 },
    { isFeatured: "yes" },
    { isFeatured: 0 },
    { storeId: "bad" },
    { storeId: null },
    { storeId: 123 },
    { storeId: String(oid()), isActive: "yes" },
  ]) {
    const { nextError } = await invoke(updateProductAdmin, {
      params: { id: String(oid()) },
      body,
    });
    assert.equal(
      nextError?.statusCode,
      400,
      `expected 400 for ${JSON.stringify(body)}`
    );
  }
  assert.equal(findCalls.length, 0, "invalid updates must not query products");

  const missing = await invoke(updateProductAdmin, {
    params: { id: String(oid()) },
    body: { name: "Missing Product Name" },
  });
  assert.equal(missing.nextError?.statusCode, 404);

  const productA = makeProductDoc(storeA._id, { slug: "admin-product-a" });
  installProductFindById([productA]);
  let saved = installSaveCapture();

  let result = await invoke(updateProductAdmin, {
    params: { id: String(productA._id) },
    body: {
      name: "Admin Updated Apples",
      price: 90,
      discountPrice: 75,
      isFeatured: true,
      isActive: false,
    },
  });
  assert.equal(result.nextError, undefined);
  assert.equal(result.res.statusCode, 200);
  assert.equal(result.res.body.message, "Product updated successfully.");
  assert.equal(saved.length, 1);
  assert.equal(productA.name, "Admin Updated Apples");
  assert.equal(productA.price, 90);
  assert.equal(productA.discountPrice, 75);
  assert.equal(productA.isFeatured, true);
  assert.equal(productA.isActive, false);
  assert.equal(String(productA.storeId), String(storeA._id));
  assert.equal(result.res.body.data.product.isActive, false);

  const inactiveOnActiveStore = makeProductDoc(storeA._id, {
    slug: "reactivate-product",
    isActive: false,
  });
  installProductFindById([inactiveOnActiveStore]);
  saved = installSaveCapture();

  result = await invoke(updateProductAdmin, {
    params: { id: String(inactiveOnActiveStore._id) },
    body: { isActive: true },
  });
  assert.equal(result.nextError, undefined);
  assert.equal(result.res.statusCode, 200);
  assert.equal(saved.length, 1);
  assert.equal(inactiveOnActiveStore.isActive, true);

  const inactiveOnInactiveStore = makeProductDoc(inactiveStore._id, {
    slug: "inactive-store-reactivate",
    isActive: false,
  });
  installProductFindById([inactiveOnInactiveStore]);
  saved = installSaveCapture();

  result = await invoke(updateProductAdmin, {
    params: { id: String(inactiveOnInactiveStore._id) },
    body: { isActive: true },
  });
  assert.equal(result.nextError?.statusCode, 400);
  assert.match(result.nextError.message, /active store/i);
  assert.equal(saved.length, 0);
  assert.equal(inactiveOnInactiveStore.isActive, false);

  const movable = makeProductDoc(storeA._id, {
    slug: "movable-product",
    isActive: false,
  });
  installProductFindById([movable]);
  saved = installSaveCapture();

  result = await invoke(updateProductAdmin, {
    params: { id: String(movable._id) },
    body: { storeId: String(storeB._id) },
  });
  assert.equal(result.nextError, undefined);
  assert.equal(result.res.statusCode, 200);
  assert.equal(saved.length, 1);
  assert.equal(String(movable.storeId), String(storeB._id));
  assert.equal(movable.isActive, false);
  assert.equal(result.res.body.data.product.storeId, String(storeB._id));

  const notMovable = makeProductDoc(storeA._id, {
    slug: "not-movable-product",
  });
  installProductFindById([notMovable]);
  saved = installSaveCapture();

  result = await invoke(updateProductAdmin, {
    params: { id: String(notMovable._id) },
    body: { storeId: String(inactiveStore._id) },
  });
  assert.equal(result.nextError?.statusCode, 400);
  assert.match(result.nextError.message, /active store/i);
  assert.equal(saved.length, 0);
  assert.equal(String(notMovable.storeId), String(storeA._id));
  assert.equal(notMovable.isActive, true);

  result = await invoke(updateProductAdmin, {
    params: { id: String(notMovable._id) },
    body: { storeId: String(oid()) },
  });
  assert.equal(result.nextError?.statusCode, 400);
  assert.equal(saved.length, 0);

  const moveAndActivate = makeProductDoc(storeA._id, {
    slug: "move-and-activate",
    isActive: false,
  });
  installProductFindById([moveAndActivate]);
  saved = installSaveCapture();

  result = await invoke(updateProductAdmin, {
    params: { id: String(moveAndActivate._id) },
    body: { storeId: String(storeB._id), isActive: true },
  });
  assert.equal(result.nextError, undefined);
  assert.equal(result.res.statusCode, 200);
  assert.equal(saved.length, 1);
  assert.equal(String(moveAndActivate.storeId), String(storeB._id));
  assert.equal(moveAndActivate.isActive, true);

  const invalidUpdates = [
    { name: "A" },
    { price: 0 },
    { price: 50 },
    { discountPrice: 120 },
    { discountPrice: 200 },
    { stock: -1 },
    { stock: 1.5 },
    { images: ["ftp://example.com/bad.jpg"] },
    { unit: "kg!" },
    { slug: "Invalid Slug" },
    { description: "short" },
    { category: "x" },
  ];

  for (const updates of invalidUpdates) {
    const doc = makeProductDoc(storeA._id, {
      slug: "invalid-update-target",
    });
    installProductFindById([doc]);
    const updateSaved = installSaveCapture();

    const { nextError } = await invoke(updateProductAdmin, {
      params: { id: String(doc._id) },
      body: updates,
    });
    assert.equal(
      nextError?.statusCode,
      400,
      `expected 400 for ${JSON.stringify(updates)}`
    );
    assert.equal(updateSaved.length, 0);
    assert.equal(String(doc.storeId), String(storeA._id));
  }
});

test("admin soft deactivates any product idempotently", async () => {
  const store = makeStore();
  installStoreMocks([store]);

  const active = makeProductDoc(store._id, {
    slug: "admin-active-product",
    isActive: true,
  });
  const inactive = makeProductDoc(store._id, {
    slug: "admin-inactive-product",
    isActive: false,
  });

  const findCalls = installProductFindById([active, inactive]);
  const saved = installSaveCapture();

  const deactivated = await invoke(deactivateProductAdmin, {
    params: { id: String(active._id) },
  });
  assert.equal(deactivated.nextError, undefined);
  assert.equal(deactivated.res.statusCode, 200);
  assert.equal(
    deactivated.res.body.message,
    "Product deactivated successfully."
  );
  assert.equal(active.isActive, false);
  assert.equal(saved.length, 1);
  assert.equal(saved[0], active);

  const again = await invoke(deactivateProductAdmin, {
    params: { id: String(inactive._id) },
  });
  assert.equal(again.nextError, undefined);
  assert.equal(again.res.statusCode, 200);
  assert.equal(again.res.body.message, "Product is already inactive.");
  assert.equal(saved.length, 1);

  const missing = await invoke(deactivateProductAdmin, {
    params: { id: String(oid()) },
  });
  assert.equal(missing.nextError?.statusCode, 404);

  const callsBefore = findCalls.length;
  const badId = await invoke(deactivateProductAdmin, {
    params: { id: "bad-id" },
  });
  assert.equal(badId.nextError?.statusCode, 400);
  assert.equal(findCalls.length, callsBefore);
});

test("product controller maps database failures to safe API errors", async () => {
  const managerId = oid();
  const ownedStore = makeStore({ managerId });
  installStoreMocks([ownedStore]);
  const managerUser = {
    id: String(managerId),
    assignedStoreId: String(ownedStore._id),
  };

  Product.prototype.save = async function () {
    const error = new Error(
      "E11000 duplicate key error collection: greenbasket.products index: slug_1 dup key"
    );
    error.code = 11000;
    error.keyPattern = { slug: 1 };
    throw error;
  };

  const duplicate = await invoke(createMyStoreProduct, {
    user: managerUser,
    body: validProductBody(),
  });
  assert.equal(duplicate.nextError?.statusCode, 409);
  assert.match(duplicate.nextError.message, /slug/i);
  assert.doesNotMatch(
    duplicate.nextError.message,
    /E11000|collection|index:/i
  );

  Product.prototype.save = async function () {
    throw new Error("mongodb://user:secret@host internal stack trace");
  };

  const failed = await invoke(createMyStoreProduct, {
    user: managerUser,
    body: validProductBody(),
  });
  assert.equal(failed.nextError?.statusCode, 500);
  assert.equal(
    failed.nextError.message,
    "Unable to complete the product request."
  );
  assert.doesNotMatch(failed.nextError.message, /mongodb|secret|stack/i);
  assert.ok(failed.nextError.cause);

  const nonNumeric = await invoke(createMyStoreProduct, {
    user: managerUser,
    body: validProductBody({ price: "not-a-number" }),
  });
  assert.equal(nonNumeric.nextError?.statusCode, 400);
  assert.equal(
    nonNumeric.nextError.message,
    "Please provide valid product details."
  );
  assert.doesNotMatch(nonNumeric.nextError.message, /Cast to Number|Product/);

  Product.findById = async () => {
    const error = new Error(
      'Cast to ObjectId failed for value "x" at path "_id"'
    );
    error.name = "CastError";
    throw error;
  };

  const cast = await invoke(getProductById, {
    params: { id: String(oid()) },
  });
  assert.equal(cast.nextError?.statusCode, 400);
  assert.equal(
    cast.nextError.message,
    "Invalid product identifier or field value."
  );
  assert.doesNotMatch(cast.nextError.message, /Cast to ObjectId/);
});

// ---------------------------------------------------------------------------
// HTTP route-level tests (real Express app + routes, mocked Mongoose)
// ---------------------------------------------------------------------------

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

test("HTTP public product routes serve only active catalog data and validate queries", async (t) => {
  const activeA = makeStore();
  const activeB = makeStore();
  const inactiveStore = makeStore({ isActive: false });

  const pA = makeProductDoc(activeA._id, {
    slug: "http-organic-banana",
    name: "Organic Banana",
    description: "Sweet yellow bananas.",
    price: 120,
    discountPrice: 100,
    category: "Fresh Fruits",
  });
  const pA2 = makeProductDoc(activeA._id, {
    slug: "http-green-capsicum",
    name: "Green Capsicum",
    description: "Crisp green capsicum.",
    price: 80,
    discountPrice: null,
    category: "Vegetables",
  });
  const pB = makeProductDoc(activeB._id, {
    slug: "http-banana-milk",
    name: "Banana Milk",
    description: "Banana flavored milk.",
    price: 60,
    discountPrice: null,
    category: "Dairy",
  });
  const pInactive = makeProductDoc(activeA._id, {
    slug: "http-inactive-banana",
    name: "Inactive Banana",
    description: "Hidden inactive banana.",
    price: 20,
    discountPrice: null,
    category: "Fresh Fruits",
    isActive: false,
  });
  const pHidden = makeProductDoc(inactiveStore._id, {
    slug: "http-hidden-store-banana",
    name: "Hidden Store Banana",
    description: "Product in inactive store.",
    price: 40,
    discountPrice: null,
    category: "Fresh Fruits",
  });

  const allProducts = [pA, pA2, pB, pInactive, pHidden];

  installStoreMocks([activeA, activeB, inactiveStore]);
  installProductFindById(allProducts);
  installProductQueryMock(allProducts);

  const call = createHttpClient(await startTestServer(t));

  const listRes = await call("/api/products");
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.success, true);
  assert.deepEqual(
    listBody.data.products.map((product) => product.id).sort(),
    [pA, pA2, pB].map((product) => String(product._id)).sort()
  );
  assert.equal(listBody.data.pagination.total, 3);

  const searchRes = await call("/api/products?search=banana");
  assert.equal(searchRes.status, 200);
  const searchBody = await searchRes.json();
  assert.deepEqual(
    searchBody.data.products.map((product) => product.id).sort(),
    [String(pA._id), String(pB._id)].sort()
  );

  const filteredRes = await call(
    `/api/products?category=Fresh%20Fruits&storeId=${activeA._id}`
  );
  assert.equal(filteredRes.status, 200);
  const filteredBody = await filteredRes.json();
  assert.deepEqual(
    filteredBody.data.products.map((product) => product.id),
    [String(pA._id)]
  );

  const paginatedRes = await call(
    "/api/products?page=2&limit=2&sort=price_asc"
  );
  assert.equal(paginatedRes.status, 200);
  const paginatedBody = await paginatedRes.json();
  assert.deepEqual(
    paginatedBody.data.products.map((product) => product.id),
    [String(pA._id)]
  );
  assert.deepEqual(paginatedBody.data.pagination, {
    page: 2,
    limit: 2,
    total: 3,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });

  const invalidPage = await call("/api/products?page=0");
  assert.equal(invalidPage.status, 400);
  const invalidPageBody = await invalidPage.json();
  assert.equal(invalidPageBody.success, false);
  assert.match(invalidPageBody.message, /page/);

  const invalidLimit = await call("/api/products?limit=999");
  assert.equal(invalidLimit.status, 400);
  assert.equal((await invalidLimit.json()).success, false);

  const detailRes = await call(`/api/products/${pA._id}`);
  assert.equal(detailRes.status, 200);
  assert.equal((await detailRes.json()).data.product.id, String(pA._id));

  for (const [path, expectedStatus] of [
    [`/api/products/${pInactive._id}`, 404],
    [`/api/products/${pHidden._id}`, 404],
    [`/api/products/${oid()}`, 404],
    ["/api/products/not-an-object-id", 400],
    ["/api/products/my-store", 401],
  ]) {
    const response = await call(path);
    assert.equal(response.status, expectedStatus, `unexpected status for ${path}`);
  }
});

test("HTTP manager product routes enforce authentication, assignment, ownership, and privileged-field rules", async (t) => {
  const adminDoc = makeUserDoc("admin");
  const customerDoc = makeUserDoc("customer");
  const managerDoc = makeUserDoc("store_manager");
  const otherManagerDoc = makeUserDoc("store_manager");
  const unassignedManagerDoc = makeUserDoc("store_manager");
  const inactiveManagerDoc = makeUserDoc("store_manager");

  const storeA = makeStore({ managerId: managerDoc._id });
  const storeB = makeStore({ managerId: otherManagerDoc._id });
  const inactiveStore = makeStore({
    managerId: inactiveManagerDoc._id,
    isActive: false,
  });

  managerDoc.assignedStoreId = storeA._id;
  otherManagerDoc.assignedStoreId = storeB._id;
  inactiveManagerDoc.assignedStoreId = inactiveStore._id;

  const users = [
    adminDoc,
    customerDoc,
    managerDoc,
    otherManagerDoc,
    unassignedManagerDoc,
    inactiveManagerDoc,
  ];
  const userMap = new Map(users.map((user) => [String(user._id), user]));
  User.findById = async (id) => userMap.get(String(id)) ?? null;
  installStoreMocks([storeA, storeB, inactiveStore]);

  const pA = makeProductDoc(storeA._id, {
    slug: "http-own-banana",
    name: "Organic Bananas",
    description: "Sweet organic bananas.",
    price: 120,
    discountPrice: 100,
    category: "Fresh Fruits",
  });
  const pA2 = makeProductDoc(storeA._id, {
    slug: "http-own-apple",
    name: "Green Apples",
    description: "Crisp green apples.",
    price: 80,
    discountPrice: null,
    category: "Fresh Fruits",
  });
  const pInactiveA = makeProductDoc(storeA._id, {
    slug: "http-own-old",
    name: "Old Product",
    description: "An older inactive product.",
    price: 30,
    discountPrice: null,
    category: "Snacks",
    isActive: false,
  });
  const pB = makeProductDoc(storeB._id, {
    slug: "http-other-product",
    name: "Other Store Product",
    description: "Belongs to another store.",
    price: 60,
    discountPrice: null,
    category: "Snacks",
  });

  const products = [pA, pA2, pInactiveA, pB];
  installProductFindById(products);
  installProductQueryMock(products);
  const savedProducts = installSaveCapture();

  const call = createHttpClient(await startTestServer(t));
  const adminToken = signAccessToken(adminDoc);
  const customerToken = signAccessToken(customerDoc);
  const managerToken = signAccessToken(managerDoc);
  const unassignedToken = signAccessToken(unassignedManagerDoc);
  const inactiveToken = signAccessToken(inactiveManagerDoc);

  // Manager listing: authentication, role, and assignment checks
  assert.equal((await call("/api/products/my-store")).status, 401);
  assert.equal(
    (await call("/api/products/my-store", { token: customerToken })).status,
    403
  );
  assert.equal(
    (await call("/api/products/my-store", { token: adminToken })).status,
    403
  );
  assert.equal(
    (await call("/api/products/my-store", { token: unassignedToken })).status,
    403
  );

  const myRes = await call("/api/products/my-store", { token: managerToken });
  assert.equal(myRes.status, 200);
  const myBody = await myRes.json();
  assert.deepEqual(
    myBody.data.products.map((product) => product.id).sort(),
    [pA, pA2, pInactiveA].map((product) => String(product._id)).sort()
  );
  assert.equal(myBody.data.pagination.total, 3);
  assert.ok(
    myBody.data.products.every(
      (product) => product.storeId === String(storeA._id)
    )
  );

  const mySearchRes = await call("/api/products/my-store?search=banana", {
    token: managerToken,
  });
  assert.equal(mySearchRes.status, 200);
  assert.deepEqual(
    (await mySearchRes.json()).data.products.map((product) => product.id),
    [String(pA._id)]
  );

  const crossStoreQuery = await call(
    `/api/products/my-store?storeId=${storeB._id}`,
    { token: managerToken }
  );
  assert.equal(crossStoreQuery.status, 403);

  // Manager creation: auth, forbidden store/privileged fields, success
  assert.equal(
    (
      await call("/api/products", {
        method: "POST",
        body: validProductBody({ slug: "http-no-auth" }),
      })
    ).status,
    401
  );
  assert.equal(
    (
      await call("/api/products", {
        method: "POST",
        token: customerToken,
        body: validProductBody({ slug: "http-customer" }),
      })
    ).status,
    403
  );
  assert.equal(
    (
      await call("/api/products", {
        method: "POST",
        token: adminToken,
        body: validProductBody({ slug: "http-admin-manager-route" }),
      })
    ).status,
    403
  );
  assert.equal(
    (
      await call("/api/products", {
        method: "POST",
        token: unassignedToken,
        body: validProductBody({ slug: "http-unassigned" }),
      })
    ).status,
    403
  );

  const crossStoreCreate = await call("/api/products", {
    method: "POST",
    token: managerToken,
    body: {
      ...validProductBody({ slug: "http-cross-store" }),
      storeId: String(storeB._id),
    },
  });
  assert.equal(crossStoreCreate.status, 403);

  const sameStoreIdCreate = await call("/api/products", {
    method: "POST",
    token: managerToken,
    body: {
      ...validProductBody({ slug: "http-same-store" }),
      storeId: String(storeA._id),
    },
  });
  assert.equal(sameStoreIdCreate.status, 403);

  for (const privileged of [{ isFeatured: true }, { isActive: false }]) {
    const response = await call("/api/products", {
      method: "POST",
      token: managerToken,
      body: { ...validProductBody({ slug: "http-privileged" }), ...privileged },
    });
    assert.equal(response.status, 403);
  }
  assert.equal(savedProducts.length, 0);

  const createRes = await call("/api/products", {
    method: "POST",
    token: managerToken,
    body: {
      ...validProductBody({
        name: "Manager New Product",
        slug: "manager-new-product",
      }),
      category: " Fresh   Fruits ",
    },
  });
  assert.equal(createRes.status, 201);
  const createBody = await createRes.json();
  assert.equal(createBody.success, true);
  assert.equal(createBody.data.product.storeId, String(storeA._id));
  assert.equal(createBody.data.product.isActive, true);
  assert.equal(createBody.data.product.isFeatured, false);
  assert.equal(createBody.data.product.slug, "manager-new-product");
  assert.equal(createBody.data.product.category, "fresh fruits");
  assert.equal(savedProducts.length, 1);
  assert.equal(String(savedProducts[0].storeId), String(storeA._id));

  const inactiveStoreCreate = await call("/api/products", {
    method: "POST",
    token: inactiveToken,
    body: validProductBody({ slug: "http-inactive-store-create" }),
  });
  assert.equal(inactiveStoreCreate.status, 403);
  assert.equal(savedProducts.length, 1);

  // Manager updates: ownership, privileged fields, success
  const crossStorePatch = await call(`/api/products/${pB._id}`, {
    method: "PATCH",
    token: managerToken,
    body: { name: "Hijacked Name" },
  });
  assert.equal(crossStorePatch.status, 403);
  assert.equal(pB.name, "Other Store Product");

  const ownershipPatch = await call(`/api/products/${pA._id}`, {
    method: "PATCH",
    token: managerToken,
    body: { storeId: String(storeB._id) },
  });
  assert.equal(ownershipPatch.status, 403);
  assert.equal(String(pA.storeId), String(storeA._id));

  const sameStoreIdPatch = await call(`/api/products/${pA._id}`, {
    method: "PATCH",
    token: managerToken,
    body: { storeId: String(storeA._id) },
  });
  assert.equal(sameStoreIdPatch.status, 403);

  const privilegedPatch = await call(`/api/products/${pA._id}`, {
    method: "PATCH",
    token: managerToken,
    body: { isActive: false, isFeatured: true },
  });
  assert.equal(privilegedPatch.status, 403);
  assert.equal(pA.isActive, true);
  assert.equal(pA.isFeatured, false);
  assert.equal(savedProducts.length, 1);

  const adminOnManagerPatch = await call(`/api/products/${pA._id}`, {
    method: "PATCH",
    token: adminToken,
    body: { name: "Admin Attempt" },
  });
  assert.equal(adminOnManagerPatch.status, 403);

  const patchRes = await call(`/api/products/${pA._id}`, {
    method: "PATCH",
    token: managerToken,
    body: { price: 110, discountPrice: 90 },
  });
  assert.equal(patchRes.status, 200);
  const patchBody = await patchRes.json();
  assert.equal(patchBody.data.product.price, 110);
  assert.equal(patchBody.data.product.discountPrice, 90);
  assert.equal(pA.price, 110);
  assert.equal(pA.discountPrice, 90);
  assert.equal(savedProducts.length, 2);

  // Manager soft deletion: ownership, role checks, idempotency
  assert.equal(
    (await call(`/api/products/${pA._id}`, { method: "DELETE" })).status,
    401
  );
  assert.equal(
    (
      await call(`/api/products/${pA._id}`, {
        method: "DELETE",
        token: customerToken,
      })
    ).status,
    403
  );
  assert.equal(
    (
      await call(`/api/products/${pA._id}`, {
        method: "DELETE",
        token: adminToken,
      })
    ).status,
    403
  );

  const crossStoreDelete = await call(`/api/products/${pB._id}`, {
    method: "DELETE",
    token: managerToken,
  });
  assert.equal(crossStoreDelete.status, 403);
  assert.equal(pB.isActive, true);
  assert.equal(savedProducts.length, 2);

  const deleteRes = await call(`/api/products/${pA._id}`, {
    method: "DELETE",
    token: managerToken,
  });
  assert.equal(deleteRes.status, 200);
  const deleteBody = await deleteRes.json();
  assert.equal(deleteBody.message, "Product deactivated successfully.");
  assert.equal(deleteBody.data.product.isActive, false);
  assert.equal(pA.isActive, false);
  assert.equal(savedProducts.length, 3);

  const repeatDelete = await call(`/api/products/${pA._id}`, {
    method: "DELETE",
    token: managerToken,
  });
  assert.equal(repeatDelete.status, 200);
  assert.equal((await repeatDelete.json()).message, "Product is already inactive.");
  assert.equal(savedProducts.length, 3);

  const adminRouteAsManager = await call("/api/products/admin", {
    method: "POST",
    token: managerToken,
    body: {
      ...validProductBody({ slug: "http-manager-admin-route" }),
      storeId: String(storeA._id),
    },
  });
  assert.equal(adminRouteAsManager.status, 403);
  assert.equal(savedProducts.length, 3);
});

test("HTTP admin product routes require admin and manage products across stores", async (t) => {
  const adminDoc = makeUserDoc("admin");
  const customerDoc = makeUserDoc("customer");
  const managerDoc = makeUserDoc("store_manager");

  const storeA = makeStore({ managerId: managerDoc._id });
  const storeB = makeStore();
  const inactiveStore = makeStore({ isActive: false });
  managerDoc.assignedStoreId = storeA._id;

  const userMap = new Map(
    [adminDoc, customerDoc, managerDoc].map((user) => [String(user._id), user])
  );
  User.findById = async (id) => userMap.get(String(id)) ?? null;
  installStoreMocks([storeA, storeB, inactiveStore]);

  const pA = makeProductDoc(storeA._id, {
    slug: "http-admin-product-a",
    name: "Admin Product A",
    description: "Product managed by admin.",
    price: 120,
    discountPrice: 100,
  });
  const pB = makeProductDoc(storeB._id, {
    slug: "http-admin-product-b",
    name: "Admin Product B",
    description: "Product in store B.",
    price: 70,
    discountPrice: null,
  });

  installProductFindById([pA, pB]);
  installProductQueryMock([pA, pB]);
  const savedProducts = installSaveCapture();

  const call = createHttpClient(await startTestServer(t));
  const adminToken = signAccessToken(adminDoc);
  const customerToken = signAccessToken(customerDoc);
  const managerToken = signAccessToken(managerDoc);

  const createBody = {
    ...validProductBody({
      name: "Admin Created Product",
      slug: "admin-created-product",
    }),
    storeId: String(storeA._id),
    isFeatured: true,
  };

  assert.equal(
    (
      await call("/api/products/admin", {
        method: "POST",
        body: createBody,
      })
    ).status,
    401
  );
  assert.equal(
    (
      await call("/api/products/admin", {
        method: "POST",
        token: customerToken,
        body: createBody,
      })
    ).status,
    403
  );
  assert.equal(
    (
      await call("/api/products/admin", {
        method: "POST",
        token: managerToken,
        body: createBody,
      })
    ).status,
    403
  );

  const createRes = await call("/api/products/admin", {
    method: "POST",
    token: adminToken,
    body: createBody,
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.equal(created.data.product.storeId, String(storeA._id));
  assert.equal(created.data.product.isFeatured, true);
  assert.equal(created.data.product.isActive, true);
  assert.equal(savedProducts.length, 1);

  const inactiveAssign = await call("/api/products/admin", {
    method: "POST",
    token: adminToken,
    body: {
      ...validProductBody({ slug: "admin-inactive-assign" }),
      storeId: String(inactiveStore._id),
    },
  });
  assert.equal(inactiveAssign.status, 400);
  assert.equal(savedProducts.length, 1);

  const invalidStore = await call("/api/products/admin", {
    method: "POST",
    token: adminToken,
    body: {
      ...validProductBody({ slug: "admin-invalid-store" }),
      storeId: "bad-id",
    },
  });
  assert.equal(invalidStore.status, 400);

  const invalidPrice = await call("/api/products/admin", {
    method: "POST",
    token: adminToken,
    body: {
      ...validProductBody({ slug: "admin-invalid-price", price: 0 }),
      storeId: String(storeA._id),
    },
  });
  assert.equal(invalidPrice.status, 400);
  assert.equal(savedProducts.length, 1);

  // Admin update permissions and store assignment rules
  assert.equal(
    (
      await call(`/api/products/admin/${pA._id}`, {
        method: "PATCH",
        body: { name: "No Auth" },
      })
    ).status,
    401
  );
  assert.equal(
    (
      await call(`/api/products/admin/${pA._id}`, {
        method: "PATCH",
        token: managerToken,
        body: { name: "Manager Attempt" },
      })
    ).status,
    403
  );
  assert.equal(
    (
      await call(`/api/products/admin/${pA._id}`, {
        method: "PATCH",
        token: customerToken,
        body: { name: "Customer Attempt" },
      })
    ).status,
    403
  );

  const patchRes = await call(`/api/products/admin/${pA._id}`, {
    method: "PATCH",
    token: adminToken,
    body: { name: "Admin Renamed Product A", isFeatured: true },
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.data.product.name, "Admin Renamed Product A");
  assert.equal(patched.data.product.isFeatured, true);
  assert.equal(pA.name, "Admin Renamed Product A");
  assert.equal(savedProducts.length, 2);

  const moveRes = await call(`/api/products/admin/${pB._id}`, {
    method: "PATCH",
    token: adminToken,
    body: { storeId: String(storeA._id), isActive: true },
  });
  assert.equal(moveRes.status, 200);
  assert.equal(
    (await moveRes.json()).data.product.storeId,
    String(storeA._id)
  );
  assert.equal(String(pB.storeId), String(storeA._id));
  assert.equal(savedProducts.length, 3);

  const moveInactive = await call(`/api/products/admin/${pB._id}`, {
    method: "PATCH",
    token: adminToken,
    body: { storeId: String(inactiveStore._id) },
  });
  assert.equal(moveInactive.status, 400);
  assert.equal(String(pB.storeId), String(storeA._id));
  assert.equal(savedProducts.length, 3);

  const missingProduct = await call(`/api/products/admin/${oid()}`, {
    method: "PATCH",
    token: adminToken,
    body: { name: "Missing Product Name" },
  });
  assert.equal(missingProduct.status, 404);

  const badProductId = await call("/api/products/admin/not-an-object-id", {
    method: "PATCH",
    token: adminToken,
    body: { name: "Bad Id Product" },
  });
  assert.equal(badProductId.status, 400);

  // Admin soft deletion and route isolation from the manager delete route
  assert.equal(
    (
      await call(`/api/products/admin/${pB._id}`, {
        method: "DELETE",
      })
    ).status,
    401
  );
  assert.equal(
    (
      await call(`/api/products/admin/${pB._id}`, {
        method: "DELETE",
        token: managerToken,
      })
    ).status,
    403
  );
  assert.equal(
    (
      await call(`/api/products/admin/${pB._id}`, {
        method: "DELETE",
        token: customerToken,
      })
    ).status,
    403
  );

  const deleteRes = await call(`/api/products/admin/${pB._id}`, {
    method: "DELETE",
    token: adminToken,
  });
  assert.equal(deleteRes.status, 200);
  const deleted = await deleteRes.json();
  assert.equal(deleted.message, "Product deactivated successfully.");
  assert.equal(deleted.data.product.isActive, false);
  assert.equal(pB.isActive, false);
  assert.equal(savedProducts.length, 4);

  const repeatDelete = await call(`/api/products/admin/${pB._id}`, {
    method: "DELETE",
    token: adminToken,
  });
  assert.equal(repeatDelete.status, 200);
  assert.equal((await repeatDelete.json()).message, "Product is already inactive.");
  assert.equal(savedProducts.length, 4);

  const managerRouteAsAdmin = await call(`/api/products/${pB._id}`, {
    method: "DELETE",
    token: adminToken,
  });
  assert.equal(managerRouteAsAdmin.status, 403);
  assert.equal(savedProducts.length, 4);
});
