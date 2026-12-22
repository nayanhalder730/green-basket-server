/**
 * Create a lightweight in-memory fixed-window rate limiter middleware.
 */
export function createRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 20,
  message = "Too many requests. Please try again later.",
  keyGenerator,
} = {}) {
  const hits = new Map();

  return (req, res, next) => {
    const now = Date.now();
    const fallbackKey = req.ip || req.socket?.remoteAddress || "unknown";
    const requestedKey = keyGenerator ? keyGenerator(req) : fallbackKey;
    const key =
      typeof requestedKey === "string" && requestedKey.length > 0
        ? requestedKey
        : fallbackKey;

    // Prune expired entries occasionally to bound memory usage.
    if (hits.size > 5000) {
      for (const [entryKey, entry] of hits.entries()) {
        if (entry.resetAt <= now) {
          hits.delete(entryKey);
        }
      }
    }

    let record = hits.get(key);
    if (!record || record.resetAt <= now) {
      record = { count: 0, resetAt: now + windowMs };
      hits.set(key, record);
    }

    record.count += 1;

    const remaining = Math.max(0, max - record.count);
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((record.resetAt - now) / 1000)
    );

    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));

    if (record.count > max) {
      res.setHeader("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        message,
      });
    }

    return next();
  };
}
