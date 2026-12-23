import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createContactHandler } from "../src/controllers/contactController.js";
import { createRateLimiter } from "../src/middleware/rateLimitMiddleware.js";
import Contact from "../src/models/Contact.js";

const validMessage = Object.freeze({
  name: "Customer Name",
  email: "customer@example.com",
  subject: "Product Inquiry",
  message: "I would like to know more about your products.",
});

function makeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function invoke(body, create) {
  const response = makeResponse();
  let forwardedError;
  await createContactHandler({ create })(
    { body },
    response,
    (error) => {
      forwardedError = error;
    }
  );
  return { response, forwardedError };
}

test("public contact submission trims fields and confirms the created record", async () => {
  let inserted;
  const createdAt = new Date("2026-12-24T10:00:00.000Z");
  const { response, forwardedError } = await invoke(
    {
      name: "  Customer Name  ",
      email: "  CUSTOMER@example.com ",
      subject: " Product Inquiry ",
      message: "  I would like to know more about your products.  ",
    },
    async (value) => {
      inserted = value;
      return { _id: "contact-record-id", createdAt };
    }
  );

  assert.equal(forwardedError, undefined);
  assert.equal(response.statusCode, 201);
  assert.deepEqual(inserted, validMessage);
  assert.deepEqual(response.body, {
    success: true,
    message: "Your message has been saved.",
    data: { id: "contact-record-id", createdAt },
  });
});

test("contact controller rejects missing fields, invalid email, empty message, and unsafe body shapes", async () => {
  const invalidCases = [
    [{ ...validMessage, subject: undefined }, "missing field"],
    [{ ...validMessage, email: "not-an-email" }, "invalid email"],
    [{ ...validMessage, message: "     " }, "empty message"],
    [{ ...validMessage, message: { $gt: "" } }, "non-text message"],
    [{ ...validMessage, role: "admin" }, "unexpected field"],
    [[validMessage], "array body"],
  ];

  for (const [body, label] of invalidCases) {
    let createCalled = false;
    const { response, forwardedError } = await invoke(body, async () => {
      createCalled = true;
      return {};
    });
    assert.equal(response.body, null, label);
    assert.equal(forwardedError?.statusCode, 400, label);
    assert.equal(createCalled, false, label);
  }
});

test("database failures return a safe retryable API error", async () => {
  const { forwardedError } = await invoke(validMessage, async () => {
    throw new Error("private database connection details");
  });
  assert.equal(forwardedError?.statusCode, 503);
  assert.match(forwardedError.message, /could not save your message/i);
  assert.doesNotMatch(forwardedError.message, /private database|stack/i);
});

test("contact rate limiter allows five requests and rejects the next one", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 5 });
  for (let request = 0; request < 5; request += 1) {
    const response = makeResponse();
    let advanced = false;
    limiter({ ip: "test-client" }, response, () => {
      advanced = true;
    });
    assert.equal(advanced, true);
  }

  const response = makeResponse();
  let advanced = false;
  limiter({ ip: "test-client" }, response, () => {
    advanced = true;
  });
  assert.equal(advanced, false);
  assert.equal(response.statusCode, 429);
  assert.equal(response.body.success, false);
  assert.ok(Number(response.headers["Retry-After"]) > 0);
});

test("contact endpoint is mounted publicly with rate limiting and no auth middleware", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const route = readFileSync(path.join(root, "src/routes/contactRoutes.js"), "utf8");
  const app = readFileSync(path.join(root, "src/app.js"), "utf8");
  assert.match(route, /router\.post\("\/", contactLimiter, createContact\)/);
  assert.doesNotMatch(route, /authenticate|authorizeRoles/);
  assert.match(app, /app\.use\("\/api\/contact", contactRoutes\)/);
});

test("Contact model requires bounded message fields and uses Mongoose timestamps", () => {
  assert.equal(Contact.schema.options.timestamps, true);
  for (const field of ["name", "email", "subject", "message"]) {
    assert.equal(Contact.schema.path(field).isRequired, true, field);
    assert.ok(Contact.schema.path(field).options.maxlength, field);
  }
});
