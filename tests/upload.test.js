import test from "node:test";
import assert from "node:assert/strict";

const originalFetch = globalThis.fetch;
const originalEnv = { ...process.env };

function restore() {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    process.env[key] = value;
  }
}

test.beforeEach(() => {
  globalThis.fetch = originalFetch;
  restore();
});

test.afterEach(() => {
  restore();
});

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Buffers must be at least 12 bytes for the length check in validateImageSignature.
const jpegBuffer = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const pngBuffer = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const webpBuffer = Buffer.from([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x00, 0x00, 0x00, 0x00, // size
  0x57, 0x45, 0x42, 0x50, // WEBP
  0x56, 0x50, 0x38, 0x08, // VP8X
]);
const textBuffer = Buffer.from("hello world this is not an image file at all");

test("validateImageSignature accepts valid JPEG buffer", async () => {
  const { validateImageSignature } = await import(
    "../src/middleware/uploadMiddleware.js"
  );
  assert.equal(validateImageSignature(jpegBuffer), "image/jpeg");
});

test("validateImageSignature accepts valid PNG buffer", async () => {
  const { validateImageSignature } = await import(
    "../src/middleware/uploadMiddleware.js"
  );
  assert.equal(validateImageSignature(pngBuffer), "image/png");
});

test("validateImageSignature accepts valid WebP buffer", async () => {
  const { validateImageSignature } = await import(
    "../src/middleware/uploadMiddleware.js"
  );
  assert.equal(validateImageSignature(webpBuffer), "image/webp");
});

test("validateImageSignature rejects non-image buffers", async () => {
  const { validateImageSignature } = await import(
    "../src/middleware/uploadMiddleware.js"
  );
  assert.throws(() => validateImageSignature(textBuffer), {
    statusCode: 400,
    message: "Invalid or unsupported image file.",
  });
});

test("validateImageSignature rejects empty buffer", async () => {
  const { validateImageSignature } = await import(
    "../src/middleware/uploadMiddleware.js"
  );
  assert.throws(() => validateImageSignature(Buffer.alloc(0)), {
    statusCode: 400,
  });
});

test("validateImageSignature rejects short buffer", async () => {
  const { validateImageSignature } = await import(
    "../src/middleware/uploadMiddleware.js"
  );
  assert.throws(() => validateImageSignature(Buffer.from([0xff, 0xd8])), {
    statusCode: 400,
  });
});

test("isImageBBConfigured returns true with valid key", async () => {
  process.env.IMAGEBB_API_KEY = "1234567890abcdef";
  const { isImageBBConfigured } = await import(
    "../src/services/imageUploadService.js"
  );
  assert.equal(isImageBBConfigured(), true);
});

test("isImageBBConfigured returns false with placeholder key", async () => {
  process.env.IMAGEBB_API_KEY = "your_imagebb_api_key_here";
  const { isImageBBConfigured } = await import(
    "../src/services/imageUploadService.js"
  );
  assert.equal(isImageBBConfigured(), false);
});

test("isImageBBConfigured returns false with missing key", async () => {
  delete process.env.IMAGEBB_API_KEY;
  const { isImageBBConfigured } = await import(
    "../src/services/imageUploadService.js"
  );
  assert.equal(isImageBBConfigured(), false);
});

test("uploadImageToImageBB returns safe fields on success", async () => {
  globalThis.fetch = async () =>
    jsonResponse({
      success: true,
      data: {
        url: "https://i.ibb.co/abc123/image.jpg",
        display_url: "https://i.ibb.co/abc123/image.jpg",
        width: 800,
        height: 600,
        size: 12345,
        delete_url: "https://ibb.co/delete/abc123",
        expiration: "2026-01-01",
      },
    });

  process.env.IMAGEBB_API_KEY = "valid-key-123";

  const { uploadImageToImageBB } = await import(
    "../src/services/imageUploadService.js"
  );
  const result = await uploadImageToImageBB({
    buffer: jpegBuffer,
    filename: "test.jpg",
  });

  assert.equal(result.url, "https://i.ibb.co/abc123/image.jpg");
  assert.equal(result.displayUrl, "https://i.ibb.co/abc123/image.jpg");
  assert.equal(result.width, 800);
  assert.equal(result.height, 600);
  assert.equal(result.size, 12345);
  assert.equal(result.deleteUrl, undefined);
  assert.equal(result.expiration, undefined);
});

test("uploadImageToImageBB throws when ImageBB not configured", async () => {
  delete process.env.IMAGEBB_API_KEY;
  const { uploadImageToImageBB } = await import(
    "../src/services/imageUploadService.js"
  );
  await assert.rejects(
    uploadImageToImageBB({ buffer: jpegBuffer, filename: "test.jpg" }),
    {
      code: "image_upload_not_configured",
    }
  );
});

test("uploadImageToImageBB throws on network failure", async () => {
  globalThis.fetch = async () => {
    throw new Error("network down");
  };
  process.env.IMAGEBB_API_KEY = "valid-key-123";
  const { uploadImageToImageBB } = await import(
    "../src/services/imageUploadService.js"
  );
  await assert.rejects(
    uploadImageToImageBB({ buffer: jpegBuffer, filename: "test.jpg" }),
    {
      code: "image_upload_provider_unavailable",
    }
  );
});

test("uploadImageToImageBB throws on non-success response", async () => {
  globalThis.fetch = async () => jsonResponse({ success: false }, 500);
  process.env.IMAGEBB_API_KEY = "valid-key-123";
  const { uploadImageToImageBB } = await import(
    "../src/services/imageUploadService.js"
  );
  await assert.rejects(
    uploadImageToImageBB({ buffer: jpegBuffer, filename: "test.jpg" }),
    {
      code: "image_upload_provider_rejected",
    }
  );
});

test("uploadImageToImageBB throws on malformed response", async () => {
  globalThis.fetch = async () => jsonResponse({ success: true, data: {} }, 200);
  process.env.IMAGEBB_API_KEY = "valid-key-123";
  const { uploadImageToImageBB } = await import(
    "../src/services/imageUploadService.js"
  );
  await assert.rejects(
    uploadImageToImageBB({ buffer: jpegBuffer, filename: "test.jpg" }),
    {
      code: "image_upload_provider_invalid_response",
    }
  );
});

test("uploadImageToImageBB does not log API key", async () => {
  const logCalls = [];
  const originalError = console.error;
  console.error = (...args) => logCalls.push(args.join(" "));

  globalThis.fetch = async () => {
    throw new Error("network down");
  };
  process.env.IMAGEBB_API_KEY = "secret-key-123";
  const { uploadImageToImageBB } = await import(
    "../src/services/imageUploadService.js"
  );

  try {
    await uploadImageToImageBB({ buffer: jpegBuffer, filename: "test.jpg" });
  } catch {}

  console.error = originalError;
  const logText = logCalls.join(" ");
  assert.ok(!logText.includes("secret-key-123"));
});

test("processUploadedFile validates signature then uploads", async () => {
  globalThis.fetch = async () =>
    jsonResponse({
      success: true,
      data: { url: "https://i.ibb.co/abc123/image.jpg", width: 800 },
    });
  process.env.IMAGEBB_API_KEY = "valid-key-123";

  const { processUploadedFile } = await import("../src/controllers/uploadController.js");
  const result = await processUploadedFile(jpegBuffer, "test.jpg");

  assert.equal(result.url, "https://i.ibb.co/abc123/image.jpg");
  assert.equal(result.width, 800);
});

test("processUploadedFile rejects invalid signature", async () => {
  process.env.IMAGEBB_API_KEY = "valid-key-123";

  const { processUploadedFile } = await import("../src/controllers/uploadController.js");
  await assert.rejects(
    processUploadedFile(textBuffer, "test.txt"),
    {
      statusCode: 400,
      message: "Invalid or unsupported image file.",
    }
  );
});

test("uploadMiddleware is a function", async () => {
  const { uploadMiddleware } = await import(
    "../src/middleware/uploadMiddleware.js"
  );
  assert.equal(typeof uploadMiddleware, "function");
});

test("upload route rejects unauthenticated requests", async () => {
  const { authenticate } = await import("../src/middleware/authMiddleware.js");
  const res = makeRes();
  let nextCalled = false;

  await authenticate(
    { cookies: {}, headers: {} },
    res,
    () => {
      nextCalled = true;
    }
  );

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.success, false);
});

test("upload route forbids customer role", async () => {
  const { authorizeRoles } = await import("../src/middleware/roleMiddleware.js");
  const res = makeRes();
  let nextCalled = false;

  await authorizeRoles(
    "store_manager",
    "admin"
  )(
    { user: { role: "customer", id: "cust1" } },
    res,
    () => {
      nextCalled = true;
    }
  );

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
});

test("upload route allows store_manager role", async () => {
  const { authorizeRoles } = await import("../src/middleware/roleMiddleware.js");
  let nextCalled = false;

  await authorizeRoles(
    "store_manager",
    "admin"
  )(
    { user: { role: "store_manager", id: "mgr1" } },
    makeRes(),
    () => {
      nextCalled = true;
    }
  );

  assert.equal(nextCalled, true);
});

test("upload route allows admin role", async () => {
  const { authorizeRoles } = await import("../src/middleware/roleMiddleware.js");
  let nextCalled = false;

  await authorizeRoles(
    "store_manager",
    "admin"
  )(
    { user: { role: "admin", id: "adm1" } },
    makeRes(),
    () => {
      nextCalled = true;
    }
  );

  assert.equal(nextCalled, true);
});

