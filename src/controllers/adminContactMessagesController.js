import Contact from "../models/Contact.js";
import ApiError from "../utils/ApiError.js";

const ALLOWED_QUERY_FIELDS = new Set(["page", "limit"]);
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_PAGE = 1_000_000;
const CONTACT_PROJECTION = "name email subject message createdAt";

function parsePositiveInteger(value, field, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new ApiError(400, `${field} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new ApiError(400, `${field} must be between 1 and ${maximum}.`);
  }
  return parsed;
}

function parsePagination(query) {
  const unexpected = Object.keys(query).filter(
    (key) => !ALLOWED_QUERY_FIELDS.has(key)
  );
  if (unexpected.length > 0) {
    throw new ApiError(400, `Unexpected query parameter(s): ${unexpected.join(", ")}.`);
  }
  return {
    page: parsePositiveInteger(query.page, "page", 1, MAX_PAGE),
    limit: parsePositiveInteger(query.limit, "limit", DEFAULT_LIMIT, MAX_LIMIT),
  };
}

function serializeDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function serializeMessage(message) {
  return {
    id: String(message._id),
    name: message.name,
    email: message.email,
    subject: message.subject,
    message: message.message,
    createdAt: serializeDate(message.createdAt),
  };
}

export async function getAdminContactMessages(req, res, next) {
  try {
    const query = req.query && typeof req.query === "object" && !Array.isArray(req.query)
      ? req.query
      : {};
    const { page, limit } = parsePagination(query);
    const [messages, total] = await Promise.all([
      Contact.find({}, CONTACT_PROJECTION)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Contact.countDocuments({}),
    ]);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    return res.status(200).json({
      success: true,
      data: {
        messages: (messages || []).map(serializeMessage),
        pagination: {
          page,
          limit,
          total,
          totalPages,
          hasNextPage: page < totalPages,
          hasPreviousPage: page > 1,
        },
      },
    });
  } catch (error) {
    if (error instanceof ApiError) return next(error);
    return next(new ApiError(503, "Unable to load contact messages right now."));
  }
}
