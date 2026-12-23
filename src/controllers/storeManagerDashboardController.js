import mongoose from "mongoose";
import Order, { ORDER_STATUSES, PAYMENT_STATUSES } from "../models/Order.js";
import Product from "../models/Product.js";
import Store from "../models/Store.js";
import ApiError from "../utils/ApiError.js";

const LOW_STOCK_MAX = 5;

function productStatisticsPipeline(storeId) {
  return [
    { $match: { storeId } },
    {
      $group: {
        _id: null,
        totalProducts: { $sum: 1 },
        availableProducts: {
          $sum: { $cond: [{ $and: ["$isActive", { $gt: ["$stock", 0] }] }, 1, 0] },
        },
        lowStockProducts: {
          $sum: {
            $cond: [
              { $and: ["$isActive", { $gte: ["$stock", 1] }, { $lte: ["$stock", LOW_STOCK_MAX] }] },
              1,
              0,
            ],
          },
        },
        outOfStockProducts: {
          $sum: { $cond: [{ $and: ["$isActive", { $eq: ["$stock", 0] }] }, 1, 0] },
        },
      },
    },
    { $project: { _id: 0 } },
  ];
}

function orderStatisticsPipeline(storeId) {
  return [
    { $match: { storeId } },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        pendingOrders: { $sum: { $cond: [{ $eq: ["$status", ORDER_STATUSES.PENDING] }, 1, 0] } },
        completedOrders: { $sum: { $cond: [{ $eq: ["$status", ORDER_STATUSES.DELIVERED] }, 1, 0] } },
        totalSalesMinor: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ["$status", ORDER_STATUSES.DELIVERED] },
                  { $eq: ["$paymentStatus", PAYMENT_STATUSES.PAID] },
                  { $isNumber: "$totalAmount" },
                  { $gt: ["$totalAmount", 0] },
                ],
              },
              { $round: [{ $multiply: ["$totalAmount", 100] }, 0] },
              0,
            ],
          },
        },
        successfulOrderCount: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $eq: ["$status", ORDER_STATUSES.DELIVERED] },
                  { $eq: ["$paymentStatus", PAYMENT_STATUSES.PAID] },
                  { $isNumber: "$totalAmount" },
                  { $gt: ["$totalAmount", 0] },
                ],
              },
              1,
              0,
            ],
          },
        },
      },
    },
    { $project: { _id: 0 } },
  ];
}

function normalizeCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0;
}

function normalizeMinor(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

export async function getStoreManagerDashboardStats(req, res, next) {
  try {
    const managerId = req.user?.id;
    const rawStoreId = req.user?.assignedStoreId;
    if (!managerId || !rawStoreId || !mongoose.isValidObjectId(rawStoreId)) {
      throw new ApiError(403, "An assigned store is required to view dashboard statistics.");
    }

    const storeId = new mongoose.Types.ObjectId(String(rawStoreId));
    const store = await Store.findOne({ _id: storeId, managerId });
    if (!store) throw new ApiError(403, "You can only view statistics for your assigned store.");

    const [productResults, orderResults] = await Promise.all([
      Product.aggregate(productStatisticsPipeline(storeId)),
      Order.aggregate(orderStatisticsPipeline(storeId)),
    ]);
    const products = Array.isArray(productResults) ? productResults[0] : null;
    const orders = Array.isArray(orderResults) ? orderResults[0] : null;

    return res.status(200).json({
      success: true,
      data: {
        products: {
          total: normalizeCount(products?.totalProducts),
          available: normalizeCount(products?.availableProducts),
          lowStock: normalizeCount(products?.lowStockProducts),
          outOfStock: normalizeCount(products?.outOfStockProducts),
          lowStockThreshold: LOW_STOCK_MAX,
        },
        orders: {
          total: normalizeCount(orders?.totalOrders),
          pending: normalizeCount(orders?.pendingOrders),
          completed: normalizeCount(orders?.completedOrders),
        },
        sales: {
          total: normalizeMinor(orders?.totalSalesMinor) / 100,
          successfulOrderCount: normalizeCount(orders?.successfulOrderCount),
        },
      },
    });
  } catch (error) {
    if (error instanceof ApiError) return next(error);
    const wrapped = new ApiError(500, "Unable to load Store Manager dashboard statistics.");
    wrapped.cause = error;
    return next(wrapped);
  }
}
