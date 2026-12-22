import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import app from "../src/app.js";
import Product from "../src/models/Product.js";
import Store from "../src/models/Store.js";
import User from "../src/models/User.js";
import { signAccessToken } from "../src/lib/jwt.js";
import { USER_ROLES } from "../src/utils/constants.js";

process.env.JWT_ACCESS_SECRET = "unit-test-access-secret";
process.env.JWT_ACCESS_EXPIRES_IN = "15m";

const originals = {
  userFind: User.find,
  userFindById: User.findById,
  storeFind: Store.find,
  storeFindById: Store.findById,
  storeCountDocuments: Store.countDocuments,
  productFind: Product.find,
  productFindById: Product.findById,
  productCountDocuments: Product.countDocuments,
};

test.afterEach(() => {
  User.find = originals.userFind;
  User.findById = originals.userFindById;
  Store.find = originals.storeFind;
  Store.findById = originals.storeFindById;
  Store.countDocuments = originals.storeCountDocuments;
  Product.find = originals.productFind;
  Product.findById = originals.productFindById;
  Product.countDocuments = originals.productCountDocuments;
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

function makeStore(overrides = {}) {
  return {
    _id: oid(),
    name: "Green Basket Market",
    slug: `green-basket-${Math.random().toString(36).slice(2, 8)}`,
    description: "Fresh food and everyday essentials.",
    logo: null,
    banner: null,
    address: "12 Market Road",
    phone: "+8801700000000",
    email: "market@example.com",
    managerId: oid(),
    isActive: true,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    ...overrides,
  };
}

function makeProduct(storeId, overrides = {}) {
  return {
    _id: oid(),
    name: "Golden Banana",
    slug: `golden-banana-${Math.random().toString(36).slice(2, 8)}`,
    description: "Ripe bananas for breakfast.",
    price: 120,
    discountPrice: 100,
    category: "fresh fruits",
    brand: "Green Basket",
    images: ["https://example.com/banana.jpg"],
    stock: 20,
    unit: "dozen",
    storeId,
    isActive: true,
    isFeatured: false,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    ...overrides,
  };
}

function createQuery(executor) {
  const state = { sort: null, skip: 0, limit: null, projection: null };
  const query = {
    select(projection) {
      state.projection = projection;
      return query;
    },
    sort(sort) {
      state.sort = sort;
      return query;
    },
    skip(value) {
      state.skip = value;
      return query;
    },
    limit(value) {
      state.limit = value;
      return query;
    },
    lean() {
      return query;
    },
    then(resolve, reject) {
      return Promise.resolve()
        .then(() => executor(state))
        .then(resolve, reject);
    },
  };
  return { query, state };
}

function compareValues(left, right) {
  if (left instanceof Date) return left.getTime() - new Date(right).getTime();
  if (right instanceof Date) return new Date(left).getTime() - right.getTime();
  if (typeof left === "number" && typeof right === "number") {
    return left - right;
  }
  return String(left ?? "").localeCompare(String(right ?? ""));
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

function matchesFilter(document, filter = {}) {
  return Object.entries(filter).every(([field, expected]) => {
    if (field === "$or") {
      return expected.some((condition) => matchesFilter(document, condition));
    }
    if (field === "$text") {
      const terms = String(expected?.$search ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      const searchable = [
        document.name,
        document.description,
        document.brand,
        document.category,
      ]
        .join(" ")
        .toLowerCase();
      return terms.some((term) => searchable.includes(term));
    }

    const actual = document[field];
    if (expected instanceof RegExp) return expected.test(String(actual ?? ""));
    if (expected && typeof expected === "object" && "$in" in expected) {
      return expected.$in.some((value) => String(value) === String(actual));
    }
    if (
      expected &&
      typeof expected === "object" &&
      "$regex" in expected
    ) {
      return new RegExp(expected.$regex, expected.$options || "").test(
        String(actual ?? "")
      );
    }
    return String(actual) === String(expected);
  });
}

function executeFind(documents, filter, state) {
  const matching = sortDocuments(
    documents.filter((document) => matchesFilter(document, filter)),
    state.sort
  );
  const start = state.skip;
  const end = state.limit === null ? undefined : start + state.limit;
  return matching.slice(start, end);
}

function installMocks({
  authUsers = [],
  managers = [],
  stores = [],
  products = [],
} = {}) {
  const calls = {
    storeFind: [],
    storeFindById: [],
    storeCountDocuments: [],
    productFind: [],
    productFindById: [],
    productCountDocuments: [],
    userFind: [],
  };

  User.findById = async (id) =>
    authUsers.find((user) => String(user._id) === String(id)) ?? null;
  User.find = (filter = {}) => {
    const { query } = createQuery(() =>
      managers.filter((manager) => matchesFilter(manager, filter))
    );
    calls.userFind.push(filter);
    return query;
  };

  Store.find = (filter = {}) => {
    const { query } = createQuery((state) =>
      executeFind(stores, filter, state)
    );
    calls.storeFind.push(filter);
    return query;
  };
  Store.findById = (id) => {
    calls.storeFindById.push(String(id));
    const { query } = createQuery(() =>
      stores.find((store) => String(store._id) === String(id)) ?? null
    );
    return query;
  };
  Store.countDocuments = async (filter = {}) => {
    calls.storeCountDocuments.push(filter);
    return stores.filter((store) => matchesFilter(store, filter)).length;
  };

  Product.find = (filter = {}) => {
    const { query } = createQuery((state) =>
      executeFind(products, filter, state)
    );
    calls.productFind.push(filter);
    return query;
  };
  Product.findById = (id) => {
    calls.productFindById.push(String(id));
    const { query } = createQuery(() =>
      products.find((product) => String(product._id) === String(id)) ?? null
    );
    return query;
  };
  Product.countDocuments = async (filter = {}) => {
    calls.productCountDocuments.push(filter);
    return products.filter((product) => matchesFilter(product, filter)).length;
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
  return (path, { token } = {}) =>
    fetch(`${baseUrl}${path}`, {
      headers: token ? { Cookie: `gb_access_token=${token}` } : {},
    });
}

test("Admin catalog routes require authentication and the active Admin role", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const customer = makeUser(USER_ROLES.CUSTOMER);
  const manager = makeUser(USER_ROLES.STORE_MANAGER);
  const inactiveAdmin = makeUser(USER_ROLES.ADMIN, { isActive: false });
  const store = makeStore();
  const product = makeProduct(store._id);
  const calls = installMocks({
    authUsers: [admin, customer, manager, inactiveAdmin],
    stores: [store],
    products: [product],
  });
  const call = createHttpClient(await startTestServer(t));
  const paths = [
    "/api/admin/stores",
    `/api/admin/stores/${store._id}`,
    "/api/admin/products",
    `/api/admin/products/${product._id}`,
  ];

  for (const path of paths) {
    assert.equal((await call(path)).status, 401, `${path} anonymous`);
    for (const [label, user] of [
      ["customer", customer],
      ["store manager", manager],
      ["inactive admin", inactiveAdmin],
    ]) {
      assert.equal(
        (await call(path, { token: signAccessToken(user) })).status,
        403,
        `${path} ${label}`
      );
    }
  }

  assert.equal(calls.storeFind.length, 0);
  assert.equal(calls.storeFindById.length, 0);
  assert.equal(calls.productFind.length, 0);
  assert.equal(calls.productFindById.length, 0);

  assert.equal(
    (await call("/api/admin/stores", { token: signAccessToken(admin) })).status,
    200
  );
  assert.equal(
    (
      await call("/api/admin/products", {
        token: signAccessToken(admin),
      })
    ).status,
    200
  );
});

test("Admin Store listing filters inactive records, paginates and serializes only a safe manager summary", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const managerId = oid();
  const assignedStore = makeStore({
    name: "River Market",
    slug: "river-market",
    address: "8 River Road",
    managerId,
    isActive: false,
    createdAt: new Date("2026-02-01T00:00:00.000Z"),
  });
  const otherStore = makeStore({
    name: "Garden Foods",
    slug: "garden-foods",
    managerId: oid(),
    isActive: true,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  const manager = {
    _id: managerId,
    name: "Assigned Manager",
    email: "manager@example.com",
    phone: "+8801711111111",
    role: USER_ROLES.STORE_MANAGER,
    isActive: true,
    assignedStoreId: assignedStore._id,
    passwordHash: "MANAGER_PASSWORD_SENTINEL",
    refreshTokens: ["MANAGER_TOKEN_SENTINEL"],
    googleId: "MANAGER_GOOGLE_SENTINEL",
  };
  const calls = installMocks({
    authUsers: [admin],
    managers: [manager],
    stores: [assignedStore, otherStore],
  });
  const call = createHttpClient(await startTestServer(t));
  const response = await call(
    `/api/admin/stores?page=1&limit=1&search=River&isActive=false&managerId=${managerId}&sort=name_asc`,
    { token: signAccessToken(admin) }
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.stores.length, 1);
  assert.equal(body.data.stores[0].id, String(assignedStore._id));
  assert.equal(body.data.stores[0].name, "River Market");
  assert.equal(body.data.stores[0].address, "8 River Road");
  assert.equal(body.data.stores[0].isActive, false);
  assert.equal(body.data.stores[0].managerId, String(managerId));
  assert.deepEqual(body.data.stores[0].manager, {
    id: String(managerId),
    name: "Assigned Manager",
    email: "manager@example.com",
    phone: "+8801711111111",
    role: USER_ROLES.STORE_MANAGER,
    isActive: true,
    assignedStoreId: String(assignedStore._id),
  });
  assert.deepEqual(body.data.pagination, {
    page: 1,
    limit: 1,
    total: 1,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });
  assert.doesNotMatch(
    JSON.stringify(body),
    /MANAGER_PASSWORD_SENTINEL|MANAGER_TOKEN_SENTINEL|MANAGER_GOOGLE_SENTINEL|passwordHash|refreshTokens|googleId/
  );
  assert.ok(calls.storeFind[0].$or);

  const paginated = await call(
    "/api/admin/stores?page=2&limit=1&sort=name_asc",
    { token: signAccessToken(admin) }
  );
  assert.equal(paginated.status, 200);
  const paginatedBody = await paginated.json();
  assert.equal(paginatedBody.data.pagination.total, 2);
  assert.equal(paginatedBody.data.pagination.totalPages, 2);
  assert.equal(paginatedBody.data.pagination.hasPreviousPage, true);

  const detail = await call(`/api/admin/stores/${assignedStore._id}`, {
    token: signAccessToken(admin),
  });
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).data.store.isActive, false);

  assert.equal(
    (
      await call(`/api/admin/stores/${oid()}`, {
        token: signAccessToken(admin),
      })
    ).status,
    404
  );
  assert.equal(
    (
      await call("/api/admin/stores/not-an-id", {
        token: signAccessToken(admin),
      })
    ).status,
    400
  );
});

test("Admin Product listing filters and paginates inactive products, retaining inactive Store associations", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const activeStore = makeStore({ name: "Active Store", isActive: true });
  const inactiveStore = makeStore({
    name: "Inactive Store",
    slug: "inactive-store",
    isActive: false,
  });
  const inactiveFeatured = makeProduct(inactiveStore._id, {
    name: "Golden Banana",
    slug: "golden-banana",
    category: "fresh fruits",
    isActive: false,
    isFeatured: true,
    price: 120,
  });
  const inactiveNotFeatured = makeProduct(inactiveStore._id, {
    name: "Banana Chips",
    slug: "banana-chips",
    category: "snacks",
    isActive: false,
    isFeatured: false,
    price: 40,
  });
  const activeProduct = makeProduct(activeStore._id, {
    name: "Green Banana",
    slug: "green-banana",
    category: "fresh fruits",
    isActive: true,
    isFeatured: true,
    price: 80,
  });
  const calls = installMocks({
    authUsers: [admin],
    stores: [activeStore, inactiveStore],
    products: [inactiveFeatured, inactiveNotFeatured, activeProduct],
  });
  const call = createHttpClient(await startTestServer(t));
  const response = await call(
    `/api/admin/products?search=banana&category=FRESH%20FRUITS&storeId=${inactiveStore._id}&isActive=false&isFeatured=true&sort=price_desc`,
    { token: signAccessToken(admin) }
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.success, true);
  assert.equal(body.data.products.length, 1);
  assert.equal(body.data.products[0].id, String(inactiveFeatured._id));
  assert.equal(body.data.products[0].price, 120);
  assert.equal(body.data.products[0].discountPrice, 100);
  assert.equal(body.data.products[0].stock, 20);
  assert.equal(body.data.products[0].category, "fresh fruits");
  assert.equal(body.data.products[0].isActive, false);
  assert.equal(body.data.products[0].isFeatured, true);
  assert.equal(body.data.products[0].storeId, String(inactiveStore._id));
  assert.deepEqual(body.data.products[0].store, {
    id: String(inactiveStore._id),
    name: "Inactive Store",
    slug: "inactive-store",
    logo: null,
    isActive: false,
  });
  assert.equal(body.data.pagination.total, 1);
  assert.equal(calls.productFind[0].category, "fresh fruits");

  const defaultPage = await call("/api/admin/products", {
    token: signAccessToken(admin),
  });
  assert.equal(defaultPage.status, 200);
  assert.equal((await defaultPage.json()).data.pagination.limit, 12);

  const paginated = await call(
    "/api/admin/products?page=2&limit=1&sort=price_asc",
    { token: signAccessToken(admin) }
  );
  assert.equal(paginated.status, 200);
  const paginatedBody = await paginated.json();
  assert.equal(paginatedBody.data.pagination.total, 3);
  assert.equal(paginatedBody.data.pagination.totalPages, 3);
  assert.equal(paginatedBody.data.pagination.hasPreviousPage, true);
  assert.equal(
    paginatedBody.data.products[0].id,
    String(activeProduct._id)
  );

  const detail = await call(`/api/admin/products/${inactiveFeatured._id}`, {
    token: signAccessToken(admin),
  });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  assert.equal(detailBody.data.product.isActive, false);
  assert.equal(detailBody.data.product.store.isActive, false);
  assert.doesNotMatch(JSON.stringify(detailBody), /passwordHash|refreshTokens/);

  assert.equal(
    (
      await call(`/api/admin/products/${oid()}`, {
        token: signAccessToken(admin),
      })
    ).status,
    404
  );
  assert.equal(
    (
      await call("/api/admin/products/not-an-id", {
        token: signAccessToken(admin),
      })
    ).status,
    400
  );
});

test("Admin catalog query filters reject invalid, repeated, and unrecognized values", async (t) => {
  const admin = makeUser(USER_ROLES.ADMIN);
  const calls = installMocks({ authUsers: [admin] });
  const call = createHttpClient(await startTestServer(t));
  const invalidStoreQueries = [
    "page=0",
    "limit=51",
    "isActive=yes",
    "managerId=invalid",
    "sort=unsafe",
    "unknown=value",
    "search%5B%5D=multiple",
  ];
  const invalidProductQueries = [
    "page=0",
    "limit=61",
    "isActive=yes",
    "isFeatured=1",
    "storeId=invalid",
    "sort=unsafe",
    `category=${"x".repeat(61)}`,
    "unknown=value",
    "search%5B%5D=multiple",
  ];

  for (const query of invalidStoreQueries) {
    assert.equal(
      (
        await call(`/api/admin/stores?${query}`, {
          token: signAccessToken(admin),
        })
      ).status,
      400,
      `Invalid store query: ${query}`
    );
  }
  for (const query of invalidProductQueries) {
    assert.equal(
      (
        await call(`/api/admin/products?${query}`, {
          token: signAccessToken(admin),
        })
      ).status,
      400,
      `Invalid product query: ${query}`
    );
  }

  assert.equal(calls.storeFind.length, 0);
  assert.equal(calls.storeCountDocuments.length, 0);
  assert.equal(calls.productFind.length, 0);
  assert.equal(calls.productCountDocuments.length, 0);
});
