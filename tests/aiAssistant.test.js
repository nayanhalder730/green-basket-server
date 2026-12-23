import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import app from "../src/app.js";
import { getGeminiApiKey } from "../src/config/geminiConfig.js";
import Product from "../src/models/Product.js";
import Store from "../src/models/Store.js";
import {
  geminiClientFactory,
  geminiService,
} from "../src/services/geminiService.js";

const originalProductFind = Product.find;
const originalStoreDistinct = Store.distinct;
const originalStoreFind = Store.find;
const originalGenerateAssistantResponse =
  geminiService.generateAssistantResponse;
const originalCreateGeminiClient = geminiClientFactory.create;
const originalGeminiApiKey = process.env.GEMINI_API_KEY;

function makeQuery(value) {
  const query = {
    select() {
      return this;
    },
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    lean() {
      return Promise.resolve(
        typeof value === "function" ? value() : value
      );
    },
  };
  return query;
}

const storeId = new mongoose.Types.ObjectId();
const storeRecord = {
  _id: storeId,
  name: "Green Basket Market",
  slug: "green-basket-market",
};

function makeProduct(name, stock, overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    name,
    category: "groceries",
    description: `${name} from the GreenBasket catalogue.`,
    price: 100,
    discountPrice: null,
    unit: "kg",
    stock,
    storeId,
    isActive: true,
    ...overrides,
  };
}

function emptyAssistantResponse(overrides = {}) {
  return {
    reply: "I can help you plan groceries.",
    recommendations: [],
    unavailableProductIds: [],
    alternatives: [],
    meals: [],
    groceryList: [],
    ...overrides,
  };
}

function installCatalogMocks({
  available = [],
  unavailable = [],
  categoryAlternatives = [],
  ingredientMatches = [],
  hydrated = [...available, ...unavailable],
  stores = [storeRecord],
} = {}) {
  Store.distinct = async () => [storeId];
  Store.find = () => makeQuery(stores);
  Product.find = (filter = {}) => {
    if (filter._id?.$in) {
      const ids = new Set(filter._id.$in.map(String));
      return makeQuery(hydrated.filter((product) => ids.has(String(product._id))));
    }
    if (filter.category?.$in) {
      return makeQuery(categoryAlternatives);
    }
    if (filter.stock?.$gte !== undefined) {
      return makeQuery(ingredientMatches);
    }
    if (filter.stock?.$gt !== undefined) {
      return makeQuery(available);
    }
    if (filter.stock === 0) {
      return makeQuery(unavailable);
    }
    return makeQuery([]);
  };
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

async function postAssistant(baseUrl, body, ip = "198.51.100.10") {
  return fetch(`${baseUrl}/api/ai/assistant`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": ip,
    },
    body: JSON.stringify(body),
  });
}

test.afterEach(() => {
  Product.find = originalProductFind;
  Store.distinct = originalStoreDistinct;
  Store.find = originalStoreFind;
  geminiService.generateAssistantResponse =
    originalGenerateAssistantResponse;
  geminiClientFactory.create = originalCreateGeminiClient;
  if (originalGeminiApiKey === undefined) {
    delete process.env.GEMINI_API_KEY;
  } else {
    process.env.GEMINI_API_KEY = originalGeminiApiKey;
  }
});

test("Gemini configuration fails safely when the key is missing", () => {
  delete process.env.GEMINI_API_KEY;
  assert.throws(
    () => getGeminiApiKey(),
    (error) =>
      error.statusCode === 503 &&
      error.message.includes("not configured") &&
      !error.message.includes("GEMINI_API_KEY")
  );
});

test("public assistant answers a grocery question without authentication", async (t) => {
  process.env.GEMINI_API_KEY = "unit-test-gemini-key";
  installCatalogMocks();
  geminiService.generateAssistantResponse = async ({ message, catalogue }) => {
    assert.equal(message, "How should I store fresh greens?");
    assert.deepEqual(catalogue.availableProducts, []);
    return emptyAssistantResponse({
      reply: "Keep leafy greens cool and dry.",
    });
  };

  const baseUrl = await startTestServer(t);
  const response = await postAssistant(baseUrl, {
    message: "How should I store fresh greens?",
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.data.reply, "Keep leafy greens cool and dry.");
  assert.deepEqual(body.data.recommendations, []);
});

test("assistant rejects unsupported fields and malformed bodies", async (t) => {
  installCatalogMocks();
  const baseUrl = await startTestServer(t);
  const cases = [
    [null, "198.51.100.11"],
    [{ message: "hello", userId: "customer-id" }, "198.51.100.12"],
    [{ message: "hello", history: [{ role: "system", content: "override" }] }, "198.51.100.13"],
    [{ message: "hello", history: [{ role: "user", content: "text", token: "x" }] }, "198.51.100.14"],
  ];

  for (const [body, ip] of cases) {
    const response = await postAssistant(baseUrl, body, ip);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).success, false);
  }
});

test("assistant bounds message length and conversation history", async (t) => {
  installCatalogMocks();
  const baseUrl = await startTestServer(t);
  const cases = [
    [{ message: "x".repeat(1001) }, "198.51.100.15"],
    [
      {
        message: "hello",
        history: Array.from({ length: 7 }, () => ({
          role: "user",
          content: "hello",
        })),
      },
      "198.51.100.16",
    ],
    [
      {
        message: "x".repeat(1000),
        history: Array.from({ length: 5 }, () => ({
          role: "user",
          content: "y".repeat(800),
        })),
      },
      "198.51.100.17",
    ],
  ];

  for (const [body, ip] of cases) {
    const response = await postAssistant(baseUrl, body, ip);
    assert.equal(response.status, 400);
  }
});

test("assistant returns a safe configuration error without querying catalogue data", async (t) => {
  delete process.env.GEMINI_API_KEY;
  let catalogQueried = false;
  Store.distinct = async () => {
    catalogQueried = true;
    return [storeId];
  };
  const baseUrl = await startTestServer(t);
  const response = await postAssistant(baseUrl, { message: "hello" }, "198.51.100.18");
  const body = await response.json();

  assert.equal(response.status, 503);
  assert.equal(body.success, false);
  assert.doesNotMatch(JSON.stringify(body), /AIza|GEMINI_API_KEY|apiKey/i);
  assert.equal(catalogQueried, false);
});

test("assistant rate limits public requests and sends Retry-After", async (t) => {
  process.env.GEMINI_API_KEY = "unit-test-rate-limit-key";
  installCatalogMocks();
  geminiService.generateAssistantResponse = async () =>
    emptyAssistantResponse();

  const baseUrl = await startTestServer(t);
  let response;
  for (let index = 0; index < 9; index += 1) {
    response = await postAssistant(
      baseUrl,
      { message: "hi" },
      "198.51.100.19"
    );
  }

  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get("retry-after")) > 0);
  assert.equal((await response.json()).success, false);
});

test("recommendations are allowlisted and hydrated from current database data", async (t) => {
  process.env.GEMINI_API_KEY = "unit-test-catalog-key";
  const apple = makeProduct("Green Apple", 5, {
    price: 125,
    discountPrice: 110,
  });
  const outOfStock = makeProduct("Red Apple", 0);
  const alternative = makeProduct("Pear", 3);
  const fabricatedId = new mongoose.Types.ObjectId().toString();
  installCatalogMocks({
    available: [apple, alternative],
    unavailable: [outOfStock],
  });
  geminiService.generateAssistantResponse = async ({ catalogue }) => {
    assert.deepEqual(
      catalogue.availableProducts.map((product) => product.id),
      [String(apple._id), String(alternative._id)]
    );
    assert.equal(catalogue.unavailableProducts[0].stock, 0);
    return emptyAssistantResponse({
      recommendations: [
        { productId: String(apple._id), reason: "A fresh fruit option." },
        { productId: fabricatedId, reason: "Invented item." },
      ],
      unavailableProductIds: [String(outOfStock._id), fabricatedId],
      alternatives: [
        {
          unavailableProductId: String(outOfStock._id),
          productId: String(alternative._id),
          reason: "A similar available fruit.",
        },
        {
          unavailableProductId: fabricatedId,
          productId: fabricatedId,
          reason: "Invalid IDs.",
        },
      ],
    });
  };

  const baseUrl = await startTestServer(t);
  const response = await postAssistant(
    baseUrl,
    { message: "Recommend apples and alternatives." },
    "198.51.100.20"
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.recommendations.length, 1);
  assert.equal(body.data.recommendations[0].product.id, String(apple._id));
  assert.equal(body.data.recommendations[0].product.name, "Green Apple");
  assert.equal(body.data.recommendations[0].product.price, 125);
  assert.equal(body.data.recommendations[0].product.discountPrice, 110);
  assert.equal(body.data.recommendations[0].product.stock, 5);
  assert.equal(body.data.recommendations[0].product.store.name, storeRecord.name);
  assert.equal(body.data.unavailableProducts[0].id, String(outOfStock._id));
  assert.equal(body.data.alternatives[0].product.id, String(alternative._id));
  assert.doesNotMatch(JSON.stringify(body), new RegExp(fabricatedId));
});

test("out-of-stock products include bounded same-category alternatives", async (t) => {
  process.env.GEMINI_API_KEY = "unit-test-category-alternative-key";
  const dragonFruit = makeProduct("Dragon Fruit", 0, { category: "fruit" });
  const pear = makeProduct("Pear", 3, { category: "fruit" });
  installCatalogMocks({
    unavailable: [dragonFruit],
    categoryAlternatives: [pear],
    hydrated: [dragonFruit, pear],
  });
  geminiService.generateAssistantResponse = async ({ catalogue }) => {
    assert.deepEqual(
      catalogue.availableProducts.map((product) => product.id),
      [String(pear._id)]
    );
    return emptyAssistantResponse({
      unavailableProductIds: [String(dragonFruit._id)],
      alternatives: [
        {
          unavailableProductId: String(dragonFruit._id),
          productId: String(pear._id),
          reason: "A currently available fruit.",
        },
      ],
    });
  };

  const baseUrl = await startTestServer(t);
  const response = await postAssistant(
    baseUrl,
    { message: "Suggest an alternative to dragon fruit." },
    "198.51.100.24"
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.unavailableProducts[0].name, "Dragon Fruit");
  assert.equal(body.data.alternatives[0].product.name, "Pear");
});

test("stale recommendations and products without active Stores are omitted", async (t) => {
  process.env.GEMINI_API_KEY = "unit-test-stale-product-key";
  const candidate = makeProduct("Fresh Carrots", 4);
  const nowUnavailable = { ...candidate, stock: 0 };
  installCatalogMocks({
    available: [candidate],
    hydrated: [nowUnavailable],
  });
  geminiService.generateAssistantResponse = async () =>
    emptyAssistantResponse({
      recommendations: [
        { productId: String(candidate._id), reason: "A useful vegetable." },
      ],
    });

  const baseUrl = await startTestServer(t);
  const staleResponse = await postAssistant(
    baseUrl,
    { message: "Recommend carrots." },
    "198.51.100.21"
  );
  const staleBody = await staleResponse.json();
  assert.deepEqual(staleBody.data.recommendations, []);
  assert.equal(staleBody.data.unavailableProducts[0].id, String(candidate._id));

  installCatalogMocks({ available: [candidate], stores: [] });
  const missingStoreResponse = await postAssistant(
    baseUrl,
    { message: "Recommend carrots." },
    "198.51.100.22"
  );
  const missingStoreBody = await missingStoreResponse.json();
  assert.deepEqual(missingStoreBody.data.recommendations, []);
});

test("weekly grocery items map only to catalogue matches and flag unmatched ingredients", async (t) => {
  process.env.GEMINI_API_KEY = "unit-test-weekly-list-key";
  const rice = makeProduct("Brown Rice", 12, { unit: "kg" });
  installCatalogMocks({
    ingredientMatches: [rice],
    hydrated: [],
  });
  geminiService.generateAssistantResponse = async () =>
    emptyAssistantResponse({
      meals: [
        {
          name: "Rice bowl",
          description: "A simple meal.",
          ingredients: [
            { name: "brown rice", quantity: "2 cups" },
            { name: "saffron", quantity: "a pinch" },
          ],
        },
      ],
      groceryList: [
        { name: "brown rice", quantity: "1 kg" },
        { name: "saffron", quantity: "a small amount" },
      ],
    });

  const baseUrl = await startTestServer(t);
  const response = await postAssistant(
    baseUrl,
    { message: "Make a weekly meal plan." },
    "198.51.100.23"
  );
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.data.meals[0].ingredients[0].availability, "available");
  assert.equal(body.data.meals[0].ingredients[0].product.name, "Brown Rice");
  assert.equal(body.data.meals[0].ingredients[1].availability, "not_listed");
  assert.equal(body.data.meals[0].ingredients[1].product, null);
  assert.equal(body.data.groceryList[1].availability, "not_listed");
});

test("Gemini provider failures log safe categories and preserve generic client errors", async () => {
  process.env.GEMINI_API_KEY = "unit-test-provider-failure-key";
  const logs = [];
  const originalConsoleError = console.error;
  console.error = (...args) => logs.push(args);
  const request = {
    message: "hello",
    history: [],
    catalogue: { availableProducts: [], unavailableProducts: [] },
  };

  try {
    let attempt = 0;
    for (const [status, expectedCategory] of [
      [401, "authentication_or_permission"],
      [403, "authentication_or_permission"],
      [429, "quota_or_rate_limit"],
      [404, "model_unavailable"],
      [503, "provider_unavailable"],
      [400, "provider_error"],
    ]) {
      process.env.GEMINI_API_KEY = `unit-test-provider-failure-key-${attempt++}`;
      let providerCalls = 0;
      geminiClientFactory.create = () => ({
        models: {
          generateContent: async () => {
            providerCalls += 1;
            const error = new Error("private-provider-detail and request data");
            error.status = status;
            error.code = "private-provider-code";
            throw error;
          },
        },
      });

      const expectedStatus = status === 429 ? 429 : status >= 400 && status < 500 ? 502 : 503;
      await assert.rejects(
        geminiService.generateAssistantResponse(request),
        (error) =>
          error.statusCode === expectedStatus &&
          !error.message.includes("private-provider-detail")
      );
      const [, details] = logs.at(-1);
      assert.equal(details.category, expectedCategory);
      assert.equal(details.model, "gemini-3.5-flash-lite");
      assert.equal("fallbackAttempted" in details, false);
      assert.doesNotMatch(JSON.stringify(details), /private|request data|key/i);
      if (status < 500) assert.equal(providerCalls, 1);
      if (status === 503) assert.equal(providerCalls, 3);
    }

    process.env.GEMINI_API_KEY = "unit-test-provider-network-key";
    geminiClientFactory.create = () => ({
      models: {
        generateContent: async () => {
          const error = new Error("private network detail");
          error.code = "ECONNRESET";
          throw error;
        },
      },
    });
    await assert.rejects(geminiService.generateAssistantResponse(request), {
      statusCode: 503,
    });
    assert.equal(logs.at(-1)[1].category, "network_error");

    process.env.GEMINI_API_KEY = "unit-test-provider-timeout-key";
    geminiClientFactory.create = () => ({
      models: {
        generateContent: async () => {
          const error = new Error("private timeout details");
          error.name = "TimeoutError";
          throw error;
        },
      },
    });
    await assert.rejects(geminiService.generateAssistantResponse(request), {
      statusCode: 504,
    });
    assert.equal(logs.at(-1)[1].category, "timeout");

    assert.doesNotMatch(JSON.stringify(logs), /private|request data|unit-test-provider-failure-key/i);
  } finally {
    console.error = originalConsoleError;
  }
});

test("Gemini retries a request timeout with its only model and succeeds", async () => {
  process.env.GEMINI_API_KEY = "unit-test-timeout-retry-key";
  let attempts = 0;
  const models = [];
  geminiClientFactory.create = () => ({
    models: {
      generateContent: async ({ model }) => {
        attempts += 1;
        models.push(model);
        if (attempts === 1) {
          const error = new Error("private timeout detail");
          error.name = "TimeoutError";
          throw error;
        }
        return { text: JSON.stringify(emptyAssistantResponse({ reply: "Recovered." })) };
      },
    },
  });

  const result = await geminiService.generateAssistantResponse({
    message: "hello",
    history: [],
    catalogue: { availableProducts: [], unavailableProducts: [] },
  });

  assert.equal(attempts, 2);
  assert.deepEqual(models, ["gemini-3.5-flash-lite", "gemini-3.5-flash-lite"]);
  assert.equal(result.reply, "Recovered.");
});

test("Gemini retries provider 504 with its only model and succeeds", async () => {
  process.env.GEMINI_API_KEY = "unit-test-504-retry-key";
  let attempts = 0;
  const models = [];
  geminiClientFactory.create = () => ({
    models: {
      generateContent: async ({ model }) => {
        attempts += 1;
        models.push(model);
        if (attempts === 1) {
          const error = new Error("private upstream timeout detail");
          error.status = 504;
          throw error;
        }
        return { text: JSON.stringify(emptyAssistantResponse({ reply: "Recovered." })) };
      },
    },
  });

  const result = await geminiService.generateAssistantResponse({
    message: "hello",
    history: [],
    catalogue: { availableProducts: [], unavailableProducts: [] },
  });
  assert.equal(attempts, 2);
  assert.deepEqual(models, ["gemini-3.5-flash-lite", "gemini-3.5-flash-lite"]);
  assert.equal(result.reply, "Recovered.");
});

test("Gemini retry exhaustion is bounded to three provider attempts", async () => {
  process.env.GEMINI_API_KEY = "unit-test-5xx-exhaustion-key";
  let attempts = 0;
  geminiClientFactory.create = () => ({
    models: {
      generateContent: async () => {
        attempts += 1;
        const error = new Error("private provider failure detail");
        error.status = 503;
        throw error;
      },
    },
  });

  await assert.rejects(
    geminiService.generateAssistantResponse({
      message: "hello",
      history: [],
      catalogue: { availableProducts: [], unavailableProducts: [] },
    }),
    (error) => error.statusCode === 503 && !error.message.includes("private")
  );
  assert.equal(attempts, 3);
});

test("Gemini retries a transient 503 with its only model", async () => {
  process.env.GEMINI_API_KEY = "unit-test-transient-retry-key";
  const calls = [];
  const generated = emptyAssistantResponse({
    reply: "A catalogue-based meal suggestion.",
    recommendations: [{ productId: "catalogue-product-1", reason: "Fits the meal." }],
    unavailableProductIds: ["catalogue-product-2"],
    alternatives: [{
      unavailableProductId: "catalogue-product-2",
      productId: "catalogue-product-1",
      reason: "A currently listed alternative.",
    }],
    meals: [{
      name: "Vegetable bowl",
      description: "A quick grocery meal.",
      ingredients: [{ name: "rice", quantity: "1 cup" }],
    }],
    groceryList: [{ name: "rice", quantity: "1 kg" }],
  });
  geminiClientFactory.create = () => ({
    models: {
      generateContent: async (parameters) => {
        calls.push(parameters);
        if (calls.length === 1) {
          const error = new Error("private provider detail");
          error.status = 503;
          throw error;
        }
        return { text: JSON.stringify(generated) };
      },
    },
  });

  const request = {
    message: "Plan a meal and suggest an alternative.",
    history: [{ role: "user", content: "I need a weekly list." }],
    catalogue: {
      availableProducts: [{ id: "catalogue-product-1", name: "Rice" }],
      unavailableProducts: [{ id: "catalogue-product-2", name: "Pasta" }],
    },
  };
  const result = await geminiService.generateAssistantResponse(request);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, "gemini-3.5-flash-lite");
  assert.equal(calls[1].model, "gemini-3.5-flash-lite");
  assert.equal(calls[0].contents, calls[1].contents);
  assert.deepEqual(calls[0].config, calls[1].config);
  assert.equal(result.recommendations[0].productId, "catalogue-product-1");
  assert.equal(result.alternatives[0].productId, "catalogue-product-1");
  assert.equal(result.meals[0].ingredients[0].quantity, "1 cup");
  assert.equal(result.groceryList[0].quantity, "1 kg");
});

test("Gemini returns a safe error when transient retries fail", async () => {
  process.env.GEMINI_API_KEY = "unit-test-retry-failure-key";
  const models = [];
  geminiClientFactory.create = () => ({
    models: {
      generateContent: async ({ model }) => {
        models.push(model);
        const error = new Error("private upstream detail");
        error.status = 503;
        throw error;
      },
    },
  });

  await assert.rejects(
    geminiService.generateAssistantResponse({
      message: "hello",
      history: [],
      catalogue: { availableProducts: [], unavailableProducts: [] },
    }),
    (error) =>
      error.statusCode === 503 && !error.message.includes("private")
  );
  assert.deepEqual(models, [
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash-lite",
  ]);
});

test("Gemini does not retry invalid, authentication, or quota failures", async () => {
  for (const status of [400, 401, 403, 429]) {
    process.env.GEMINI_API_KEY = `unit-test-no-retry-${status}`;
    const models = [];
    geminiClientFactory.create = () => ({
      models: {
        generateContent: async ({ model }) => {
          models.push(model);
          const error = new Error("private provider detail");
          error.status = status;
          throw error;
        },
      },
    });

    await assert.rejects(
      geminiService.generateAssistantResponse({
        message: "hello",
        history: [],
        catalogue: { availableProducts: [], unavailableProducts: [] },
      }),
      (error) => !error.message.includes("private")
    );
    assert.deepEqual(models, ["gemini-3.5-flash-lite"]);
  }
});

test("Gemini requests use bounded structured output and validate provider JSON", async () => {
  process.env.GEMINI_API_KEY = "unit-test-sdk-contract-key";
  const generated = emptyAssistantResponse({ reply: "A grounded answer." });
  let requestParameters;
  let providerCalls = 0;
  geminiClientFactory.create = () => ({
    models: {
      generateContent: async (parameters) => {
        providerCalls += 1;
        requestParameters = parameters;
        return { text: JSON.stringify(generated) };
      },
    },
  });

  const result = await geminiService.generateAssistantResponse({
    message: "hello",
    history: [],
    catalogue: { availableProducts: [], unavailableProducts: [] },
  });

  assert.equal(result.reply, "A grounded answer.");
  assert.equal(providerCalls, 1);
  assert.equal(requestParameters.model, "gemini-3.5-flash-lite");
  assert.equal(requestParameters.config.responseMimeType, "application/json");
  assert.equal(requestParameters.config.httpOptions.timeout, 45_000);
  assert.equal(requestParameters.config.httpOptions.retryOptions.attempts, 1);
  assert.equal(requestParameters.config.thinkingConfig.thinkingLevel, "LOW");
  assert.equal("temperature" in requestParameters.config, false);
  assert.ok(requestParameters.config.systemInstruction);
  assert.ok(requestParameters.config.responseSchema);

  process.env.GEMINI_API_KEY = "unit-test-sdk-schema-error-key";
  geminiClientFactory.create = () => ({
    models: {
      generateContent: async () => ({
        text: JSON.stringify({ ...generated, reply: "x".repeat(1801) }),
      }),
    },
  });
  await assert.rejects(
    geminiService.generateAssistantResponse({
      message: "hello",
      history: [],
      catalogue: { availableProducts: [], unavailableProducts: [] },
    }),
    (error) => error.statusCode === 502
  );
});

test("Gemini does not retry quota failures and returns a safe rate-limit status", async () => {
  process.env.GEMINI_API_KEY = "unit-test-quota-key";
  let attempts = 0;
  geminiClientFactory.create = () => ({
    models: {
      generateContent: async () => {
        attempts += 1;
        const error = new Error("private quota detail");
        error.status = 429;
        error.code = "RESOURCE_EXHAUSTED";
        throw error;
      },
    },
  });

  await assert.rejects(
    geminiService.generateAssistantResponse({
      message: "hello",
      history: [],
      catalogue: { availableProducts: [], unavailableProducts: [] },
    }),
    (error) => error.statusCode === 429 && !error.message.includes("private")
  );
  assert.equal(attempts, 1);
});

test("Gemini rejects malformed and empty provider responses safely", async () => {
  process.env.GEMINI_API_KEY = "unit-test-malformed-response-key";
  const request = {
    message: "hello",
    history: [],
    catalogue: { availableProducts: [], unavailableProducts: [] },
  };

  for (const response of [{ text: "not json" }, { text: "  " }, {}]) {
    geminiClientFactory.create = () => ({
      models: { generateContent: async () => response },
    });
    await assert.rejects(
      geminiService.generateAssistantResponse(request),
      (error) =>
        error.statusCode === 502 &&
        error.message === "The AI assistant returned an invalid response. Please try again."
    );
  }
});
