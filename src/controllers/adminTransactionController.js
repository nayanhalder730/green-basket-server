import mongoose from "mongoose";
import Order, { PAYMENT_STATUS_VALUES } from "../models/Order.js";
import User from "../models/User.js";
import ApiError from "../utils/ApiError.js";

const ALLOWED_QUERY_FIELDS = new Set(["page", "limit", "paymentStatus"]);
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_PAGE = 1_000_000;
const CUSTOMER_PROJECTION = "name email";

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

function parseTransactionQuery(query) {
  const unexpected = Object.keys(query).filter((key) => !ALLOWED_QUERY_FIELDS.has(key));
  if (unexpected.length > 0) {
    throw new ApiError(400, `Unexpected query parameter(s): ${unexpected.join(", ")}.`);
  }

  const page = parsePositiveInteger(query.page, "page", 1, MAX_PAGE);
  const limit = parsePositiveInteger(query.limit, "limit", DEFAULT_LIMIT, MAX_LIMIT);
  let paymentStatus;
  if (query.paymentStatus !== undefined) {
    if (
      typeof query.paymentStatus !== "string" ||
      !PAYMENT_STATUS_VALUES.includes(query.paymentStatus)
    ) {
      throw new ApiError(
        400,
        `Invalid paymentStatus. paymentStatus must be one of: ${PAYMENT_STATUS_VALUES.join(", ")}.`
      );
    }
    paymentStatus = query.paymentStatus;
  }

  return { page, limit, paymentStatus };
}

function buildPagination(page, limit, total) {
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
  return {
    page,
    limit,
    total,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
}

function serializeCustomer(customer) {
  if (!customer) return null;
  return {
    id: String(customer._id),
    name: customer.name,
    email: customer.email,
  };
}

function serializeDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function serializeTransaction(order, customer) {
  return {
    id: String(order._id),
    orderId: String(order._id),
    orderNumber: order.orderNumber,
    transactionId: order.transactionId || null,
    customer: serializeCustomer(customer),
    amount: order.totalAmount,
    currency: order.currency || null,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    orderStatus: order.status,
    paidAt: serializeDate(order.paidAt),
    refundedAt: serializeDate(order.refundedAt),
    createdAt: serializeDate(order.createdAt),
  };
}

/** GET /api/admin/transactions — read-only payment records backed by Orders. */
export async function getAdminTransactions(req, res, next) {
  try {
    const query = req.query && typeof req.query === "object" && !Array.isArray(req.query)
      ? req.query
      : {};
    const { page, limit, paymentStatus } = parseTransactionQuery(query);
    const filter = paymentStatus ? { paymentStatus } : {};
    const [orders, total] = await Promise.all([
      Order.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Order.countDocuments(filter),
    ]);

    const orderList = orders || [];
    const customerIds = [
      ...new Set(
        orderList
          .map((order) => (order.customerId ? String(order.customerId) : ""))
          .filter((id) => mongoose.isValidObjectId(id))
      ),
    ];
    const customers = customerIds.length
      ? await User.find({ _id: { $in: customerIds } }, CUSTOMER_PROJECTION)
      : [];
    const customersById = new Map(
      (customers || []).map((customer) => [String(customer._id), customer])
    );

    return res.status(200).json({
      success: true,
      data: {
        transactions: orderList.map((order) =>
          serializeTransaction(
            order,
            customersById.get(String(order.customerId)) ?? null
          )
        ),
        pagination: buildPagination(page, limit, total),
      },
    });
  } catch (error) {
    if (error instanceof ApiError) return next(error);
    return next(new ApiError(500, "Unable to load Admin payment transactions."));
  }
}
