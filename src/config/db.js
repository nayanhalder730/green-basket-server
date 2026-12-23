import mongoose from "mongoose";

let connectionPromise;

/**
 * Connect to MongoDB using Mongoose and return the active Mongoose connection.
 */
export function connectDB() {
  const uri = process.env.MONGODB_URI;

  if (!uri || uri === "your_mongodb_uri_here") {
    return Promise.reject(
      new Error("MONGODB_URI environment variable is not configured.")
    );
  }

  if (mongoose.connection.readyState === 1) {
    return Promise.resolve(mongoose.connection);
  }

  if (connectionPromise) {
    return connectionPromise;
  }

  if (mongoose.connection.readyState === 3) {
    return Promise.reject(new Error("MongoDB connection is closing."));
  }

  let pendingConnection;
  try {
    pendingConnection = mongoose.connection.readyState === 2
      ? mongoose.connection.asPromise()
      : mongoose.connect(uri);
  } catch (error) {
    return Promise.reject(error);
  }

  const inFlight = Promise.resolve(pendingConnection)
    .then((connection) => connection?.connection ?? mongoose.connection)
    .finally(() => {
      if (connectionPromise === inFlight) {
        connectionPromise = undefined;
      }
    });
  connectionPromise = inFlight;
  return inFlight;
}
