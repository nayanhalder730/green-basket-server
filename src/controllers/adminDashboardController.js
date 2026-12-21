import Order, {
  ORDER_STATUSES,
  PAYMENT_STATUSES,
} from "../models/Order.js";
import Product from "../models/Product.js";
import Store from "../models/Store.js";
import User from "../models/User.js";
import ApiError from "../utils/ApiError.js";
import { USER_ROLES } from "../utils/constants.js";

// All order counts are computed in one aggregation pass. Status values come
// from the Order model constants so the pipeline can never drift from the schema.
function buildOrderStatsPipeline() {
  return [
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        pendingOrders: {
          $sum: {
            $cond: [{ $eq: ["$status", ORDER_STATUSES.PENDING] }, 1, 0],
          },
        },
        confirmedOrders: {
          $sum: {
            $cond: [{ $eq: ["$status", ORDER_STATUSES.CONFIRMED] }, 1, 0],
          },
        },
        deliveredOrders: {
          $sum: {
            $cond: [{ $eq: ["$status", ORDER_STATUSES.DELIVERED] }, 1, 0],
          },
        },
        cancelledOrders: {
          $sum: {
            $cond: [{ $eq: ["$status", ORDER_STATUSES.CANCELLED] }, 1, 0],
          },
        },
      },
    },
    {
      $project: {
        _id: 0,
        totalOrders: 1,
        pendingOrders: 1,
        confirmedOrders: 1,
        deliveredOrders: 1,
        cancelledOrders: 1,
      },
    },
  ];
}

// Revenue is recognised only for orders explicitly marked as paid and not
// cancelled. Unpaid (including fresh COD orders), failed, refunded, and
// cancelled orders are excluded. Amounts are summed in minor units so
// fractional currency values do not accumulate floating-point drift.
function buildRevenueStatsPipeline() {
  return [
    {
      $match: {
        paymentStatus: PAYMENT_STATUSES.PAID,
        status: { $ne: ORDER_STATUSES.CANCELLED },
      },
    },
    {
      $group: {
        _id: null,
        totalRevenueMinor: {
          $sum: {
            $round: [{ $multiply: ["$totalAmount", 100] }, 0],
          },
        },
        successfulPaymentCount: { $sum: 1 },
      },
    },
    {
      $project: {
        _id: 0,
        totalRevenueMinor: 1,
        successfulPaymentCount: 1,
      },
    },
  ];
}

function normalizeCount(value) {
  const count = Number(value);
  if (!Number.isFinite(count) || count <= 0) {
    return 0;
  }
  return Math.trunc(count);
}

function normalizeMinorUnits(value) {
  const minor = Number(value);
  if (!Number.isFinite(minor) || minor <= 0) {
    return 0;
  }
  return Math.round(minor);
}

function mapDashboardError(error) {
  if (error instanceof ApiError) {
    return error;
  }

  const wrapped = new ApiError(500, "Unable to load dashboard statistics.");
  wrapped.cause = error;
  return wrapped;
}

/**
 * GET /api/admin/dashboard/stats
 * Read-only dashboard analytics computed dynamically from MongoDB. Totals for
 * users, stores, and products include inactive/deactivated records because
 * those documents are retained and can be reactivated by admins.
 */
export async function getAdminDashboardStats(req, res, next) {
  try {
    const [
      totalCustomers,
      totalStoreManagers,
      totalAdmins,
      totalStores,
      totalProducts,
      orderStatsResults,
      revenueStatsResults,
    ] = await Promise.all([
      User.countDocuments({ role: USER_ROLES.CUSTOMER }),
      User.countDocuments({ role: USER_ROLES.STORE_MANAGER }),
      User.countDocuments({ role: USER_ROLES.ADMIN }),
      Store.countDocuments({}),
      Product.countDocuments({}),
      Order.aggregate(buildOrderStatsPipeline()),
      Order.aggregate(buildRevenueStatsPipeline()),
    ]);

    const orderStats = Array.isArray(orderStatsResults)
      ? orderStatsResults[0]
      : null;
    const revenueStats = Array.isArray(revenueStatsResults)
      ? revenueStatsResults[0]
      : null;
    const totalRevenueMinor = normalizeMinorUnits(
      revenueStats?.totalRevenueMinor
    );

    return res.status(200).json({
      success: true,
      message: "Dashboard statistics retrieved successfully.",
      data: {
        users: {
          totalCustomers: normalizeCount(totalCustomers),
          totalStoreManagers: normalizeCount(totalStoreManagers),
          totalAdmins: normalizeCount(totalAdmins),
        },
        stores: {
          totalStores: normalizeCount(totalStores),
        },
        products: {
          totalProducts: normalizeCount(totalProducts),
        },
        orders: {
          totalOrders: normalizeCount(orderStats?.totalOrders),
          pendingOrders: normalizeCount(orderStats?.pendingOrders),
          confirmedOrders: normalizeCount(orderStats?.confirmedOrders),
          deliveredOrders: normalizeCount(orderStats?.deliveredOrders),
          cancelledOrders: normalizeCount(orderStats?.cancelledOrders),
        },
        revenue: {
          totalRevenue: totalRevenueMinor / 100,
          successfulPaymentCount: normalizeCount(
            revenueStats?.successfulPaymentCount
          ),
        },
      },
    });
  } catch (error) {
    return next(mapDashboardError(error));
  }
}
