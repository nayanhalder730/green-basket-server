import test from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import { connectDB } from "../src/config/db.js";
import { databaseConnectionMiddleware } from "../src/middleware/databaseConnectionMiddleware.js";

const originalConnect = mongoose.connect;
const originalUri = process.env.MONGODB_URI;
const originalVercel = process.env.VERCEL;
const originalNodeEnv = process.env.NODE_ENV;
const originalReadyState = mongoose.connection.readyState;

test.beforeEach(() => {
  process.env.MONGODB_URI = "mongodb://unit-test.invalid/greenbasket";
  process.env.VERCEL = "1";
  delete process.env.NODE_ENV;
  mongoose.connection.readyState = 0;
});

test.afterEach(() => {
  mongoose.connect = originalConnect;
  mongoose.connection.readyState = originalReadyState;
  if (originalUri === undefined) delete process.env.MONGODB_URI;
  else process.env.MONGODB_URI = originalUri;
  if (originalVercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = originalVercel;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

test("connectDB reuses a healthy Mongoose connection", async () => {
  let connectCalls = 0;
  mongoose.connection.readyState = 1;
  mongoose.connect = async () => {
    connectCalls += 1;
    return mongoose;
  };

  assert.equal(await connectDB(), mongoose.connection);
  assert.equal(connectCalls, 0);
});

test("concurrent connectDB calls share one in-flight initialization", async () => {
  let connectCalls = 0;
  let resolveConnect;
  mongoose.connect = () => {
    connectCalls += 1;
    return new Promise((resolve) => {
      resolveConnect = () => {
        mongoose.connection.readyState = 1;
        resolve(mongoose);
      };
    });
  };

  const first = connectDB();
  const second = connectDB();
  assert.equal(connectCalls, 1);
  resolveConnect();
  assert.equal(await first, mongoose.connection);
  assert.equal(await second, mongoose.connection);
});

test("failed connection initialization clears the promise for a later retry", async () => {
  let connectCalls = 0;
  mongoose.connect = async () => {
    connectCalls += 1;
    if (connectCalls === 1) throw new Error("private connection detail");
    mongoose.connection.readyState = 1;
    return mongoose;
  };

  await assert.rejects(connectDB(), /private connection detail/);
  assert.equal(await connectDB(), mongoose.connection);
  assert.equal(connectCalls, 2);
});

test("serverless requests wait for a shared connection before continuing", async () => {
  let connectCalls = 0;
  let resolveConnect;
  mongoose.connect = () => {
    connectCalls += 1;
    return new Promise((resolve) => {
      resolveConnect = () => {
        mongoose.connection.readyState = 1;
        resolve(mongoose);
      };
    });
  };

  let continued = 0;
  const first = new Promise((resolve) =>
    databaseConnectionMiddleware({}, {}, (error) => {
      assert.equal(error, undefined);
      continued += 1;
      resolve();
    })
  );
  const second = new Promise((resolve) =>
    databaseConnectionMiddleware({}, {}, (error) => {
      assert.equal(error, undefined);
      continued += 1;
      resolve();
    })
  );

  assert.equal(connectCalls, 1);
  assert.equal(continued, 0);
  resolveConnect();
  await Promise.all([first, second]);
  assert.equal(continued, 2);
});

test("serverless connection failure passes a safe 503 error to Express", async () => {
  mongoose.connect = async () => {
    throw new Error("private connection detail");
  };

  const error = await new Promise((resolve) =>
    databaseConnectionMiddleware({}, {}, resolve)
  );
  assert.equal(error.statusCode, 503);
  assert.equal(
    error.message,
    "Database service is temporarily unavailable. Please try again later."
  );
  assert.doesNotMatch(error.message, /private connection detail|mongodb/i);
});

test("local development requests continue without a new connection attempt", () => {
  process.env.VERCEL = "0";
  process.env.NODE_ENV = "development";
  let nextCalls = 0;
  mongoose.connect = () => {
    throw new Error("should not connect in local development middleware");
  };

  databaseConnectionMiddleware({}, {}, () => {
    nextCalls += 1;
  });
  assert.equal(nextCalls, 1);
});
