import { connectDB } from "../config/db.js";
import ApiError from "../utils/ApiError.js";

const DATABASE_UNAVAILABLE_MESSAGE =
  "Database service is temporarily unavailable. Please try again later.";

export function databaseConnectionMiddleware(req, _res, next) {
  const isServerlessRuntime =
    process.env.VERCEL === "1" || process.env.NODE_ENV === "production";
  if (!isServerlessRuntime) {
    return next();
  }

  connectDB().then(
    () => next(),
    () => next(new ApiError(503, DATABASE_UNAVAILABLE_MESSAGE))
  );
}
