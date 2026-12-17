import mongoose from "mongoose";

/**
 * Connect to MongoDB using Mongoose and return the active Mongoose connection.
 */
export async function connectDB() {
  const uri = process.env.MONGODB_URI;

  if (!uri || uri === "your_mongodb_uri_here") {
    throw new Error("MONGODB_URI environment variable is not configured.");
  }

  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  const conn = await mongoose.connect(uri);
  console.log(`MongoDB connected: ${conn.connection.host}`);
  return conn.connection;
}
