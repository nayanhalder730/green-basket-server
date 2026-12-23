import mongoose from "mongoose";
import Cart from "../models/Cart.js";
import Order, {
  ORDER_STATUSES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
} from "../models/Order.js";
import ApiError from "../utils/ApiError.js";
import { getStripeConfig } from "../config/stripeConfig.js";
import { stripeGateway } from "../services/stripeService.js";
import { restoreCancelledOrderStockOrRollback } from "./orderController.js";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;
const CHECKOUT_SESSION_ID_PATTERN = /^cs_(test|live)_[A-Za-z0-9]+$/;

function isValidObjectId(value) {
  return (
    typeof value === "string" &&
    OBJECT_ID_PATTERN.test(value) &&
    mongoose.isValidObjectId(value)
  );
}

function isValidCheckoutSessionId(value) {
  return (
    typeof value === "string" &&
    CHECKOUT_SESSION_ID_PATTERN.test(value)
  );
}

function getPaymentIntentId(session) {
  if (typeof session.payment_intent === "string") {
    return session.payment_intent;
  }
  return session.payment_intent?.id ?? null;
}

function buildOrderCartFilter(order) {
  const items = Array.isArray(order.items) ? order.items : [];
  const filter = {
    _id: order.stripeCartId,
    userId: order.customerId,
    storeId: order.storeId,
    items: { $size: items.length },
  };

  if (items.length > 0) {
    filter.$and = items.map((item) => ({
      items: {
        $elemMatch: {
          productId: item.productId,
          quantity: item.quantity,
        },
      },
    }));
  }

  return filter;
}

async function clearPaidOrderCart(order) {
  if (!order.stripeCartId) {
    // Buy Now orders reserve only their selected product and intentionally do
    // not mutate the customer's existing cart.
    return;
  }

  await Cart.findOneAndUpdate(
    buildOrderCartFilter(order),
    { $set: { storeId: null, items: [] } },
    { new: true }
  );
}

function isStripeSessionForOrder(session, order) {
  const { currency } = getStripeConfig();
  return (
    session.mode === "payment" &&
    (!order.stripeCheckoutSessionId ||
      session.id === order.stripeCheckoutSessionId) &&
    session.client_reference_id === String(order._id) &&
    session.metadata?.orderId === String(order._id) &&
    session.metadata?.customerId === String(order.customerId) &&
    session.metadata?.orderNumber === order.orderNumber &&
    session.metadata?.checkoutKey === order.stripeCheckoutKey &&
    session.amount_total === Math.round(order.totalAmount * 100) &&
    String(session.currency || "").toLowerCase() ===
      String(order.currency || currency).toLowerCase()
  );
}

async function findOrderForSession(session) {
  const orderId = session.metadata?.orderId;
  const customerId = session.metadata?.customerId;
  if (!isValidObjectId(orderId) || !isValidObjectId(customerId)) {
    return null;
  }

  const orderFilter = {
    _id: orderId,
    customerId,
    paymentMethod: PAYMENT_METHODS.STRIPE,
  };
  const linkedOrder = await Order.findOne({
    ...orderFilter,
    stripeCheckoutSessionId: session.id,
  });
  if (linkedOrder) {
    return linkedOrder;
  }

  const checkoutKey = session.metadata?.checkoutKey;
  if (typeof checkoutKey !== "string" || !/^[a-f0-9]{64}$/.test(checkoutKey)) {
    return null;
  }

  const pendingOrder = await Order.findOne({
    ...orderFilter,
    stripeCheckoutKey: checkoutKey,
  });
  if (!pendingOrder || !isStripeSessionForOrder(session, pendingOrder)) {
    return null;
  }
  if (pendingOrder.stripeCheckoutSessionId) {
    return null;
  }

  const associatedOrder = await Order.findOneAndUpdate(
    {
      ...orderFilter,
      stripeCheckoutKey: checkoutKey,
      stripeCheckoutSessionId: null,
    },
    { $set: { stripeCheckoutSessionId: session.id } },
    { new: true, runValidators: true }
  );
  if (associatedOrder) {
    return associatedOrder;
  }

  return Order.findOne({
    ...orderFilter,
    stripeCheckoutSessionId: session.id,
  });
}

async function refundIneligiblePayment(order, session, paymentIntentId, paidAt) {
  const refund = await stripeGateway.createRefund(
    {
      payment_intent: paymentIntentId,
      metadata: { orderId: String(order._id) },
    },
    { idempotencyKey: `greenbasket-refund-${order._id}` }
  );

  if (!refund?.id) {
    throw new Error("Stripe did not return a refund identifier.");
  }

  const now = new Date();
  const set = {
    transactionId: paymentIntentId,
    paidAt,
    stripeRefundId: refund.id,
    paymentStatus:
      refund.status === "succeeded"
        ? PAYMENT_STATUSES.REFUNDED
        : PAYMENT_STATUSES.FAILED,
    ...(refund.status === "succeeded" ? { refundedAt: now } : {}),
  };

  await Order.findOneAndUpdate(
    {
      _id: order._id,
      stripeCheckoutSessionId: session.id,
      paymentStatus: { $ne: PAYMENT_STATUSES.PAID },
    },
    { $set: set },
    { new: true, runValidators: true }
  );
}

async function handleSuccessfulCheckout(session, eventCreatedAt) {
  if (session.payment_status !== "paid") {
    return;
  }

  const order = await findOrderForSession(session);
  if (!order) {
    // Do not acknowledge a verified paid event that could not be associated
    // with its Order. A non-2xx response lets Stripe retry instead of silently
    // leaving a successfully paid Order permanently unpaid.
    console.error("Stripe webhook stage failed: paid_order_association_missing");
    throw new ApiError(503, "Unable to match paid Stripe session to an order.");
  }

  if (!isStripeSessionForOrder(session, order)) {
    throw new ApiError(400, "Stripe Checkout session does not match its order.");
  }

  if (order.paymentStatus === PAYMENT_STATUSES.PAID) {
    await clearPaidOrderCart(order);
    return;
  }
  if (order.paymentStatus === PAYMENT_STATUSES.REFUNDED) {
    return;
  }

  const paymentIntentId = getPaymentIntentId(session);
  if (!paymentIntentId) {
    throw new Error("Paid Stripe Checkout session has no PaymentIntent.");
  }

  const paidAt = new Date(eventCreatedAt * 1000);
  if (
    order.status !== ORDER_STATUSES.PENDING ||
    order.paymentStatus !== PAYMENT_STATUSES.UNPAID
  ) {
    await refundIneligiblePayment(order, session, paymentIntentId, paidAt);
    return;
  }

  const paidOrder = await Order.findOneAndUpdate(
    {
      _id: order._id,
      customerId: order.customerId,
      paymentMethod: PAYMENT_METHODS.STRIPE,
      stripeCheckoutSessionId: session.id,
      status: ORDER_STATUSES.PENDING,
      paymentStatus: PAYMENT_STATUSES.UNPAID,
    },
    {
      $set: {
        paymentStatus: PAYMENT_STATUSES.PAID,
        transactionId: paymentIntentId,
        paidAt,
      },
    },
    { new: true, runValidators: true }
  );

  if (paidOrder) {
    await clearPaidOrderCart(paidOrder);
    return;
  }

  const currentOrder = await findOrderForSession(session);
  if (!currentOrder) {
    return;
  }
  if (currentOrder.paymentStatus === PAYMENT_STATUSES.PAID) {
    await clearPaidOrderCart(currentOrder);
    return;
  }

  await refundIneligiblePayment(currentOrder, session, paymentIntentId, paidAt);
}

async function handleFailedCheckout(session, note) {
  const order = await findOrderForSession(session);
  if (!order) {
    return;
  }
  if (!isStripeSessionForOrder(session, order)) {
    throw new ApiError(400, "Stripe Checkout session does not match its order.");
  }
  if (
    order.status !== ORDER_STATUSES.PENDING ||
    order.paymentStatus !== PAYMENT_STATUSES.UNPAID
  ) {
    return;
  }

  const historyEntry = {
    status: ORDER_STATUSES.CANCELLED,
    changedAt: new Date(),
    note,
  };
  const cancelledOrder = await Order.findOneAndUpdate(
    {
      _id: order._id,
      customerId: order.customerId,
      paymentMethod: PAYMENT_METHODS.STRIPE,
      stripeCheckoutSessionId: session.id,
      status: ORDER_STATUSES.PENDING,
      paymentStatus: PAYMENT_STATUSES.UNPAID,
    },
    {
      $set: {
        status: ORDER_STATUSES.CANCELLED,
        paymentStatus: PAYMENT_STATUSES.FAILED,
      },
      $push: { statusHistory: historyEntry },
    },
    { new: true, runValidators: true }
  );

  if (!cancelledOrder) {
    return;
  }

  await restoreCancelledOrderStockOrRollback(cancelledOrder, {
    orderScopeFilter: {
      _id: order._id,
      customerId: order.customerId,
      stripeCheckoutSessionId: session.id,
    },
    previousStatus: ORDER_STATUSES.PENDING,
    previousPaymentStatus: PAYMENT_STATUSES.UNPAID,
    historyEntry,
  });
}

async function handleRefundUpdated(refund) {
  if (refund.status !== "succeeded" || !refund.metadata?.orderId) {
    return;
  }

  if (!isValidObjectId(refund.metadata.orderId)) {
    return;
  }

  await Order.findOneAndUpdate(
    {
      _id: refund.metadata.orderId,
      stripeRefundId: refund.id,
      paymentStatus: PAYMENT_STATUSES.FAILED,
    },
    {
      $set: {
        paymentStatus: PAYMENT_STATUSES.REFUNDED,
        refundedAt: new Date(),
      },
    },
    { new: true, runValidators: true }
  );
}

async function processStripeEvent(event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      await handleSuccessfulCheckout(event.data.object, event.created);
      return;
    case "checkout.session.expired":
      await handleFailedCheckout(
        event.data.object,
        "Stripe Checkout session expired before payment."
      );
      return;
    case "checkout.session.async_payment_failed":
      await handleFailedCheckout(
        event.data.object,
        "Stripe reported that the payment failed."
      );
      return;
    case "refund.updated":
      await handleRefundUpdated(event.data.object);
      return;
    default:
      return;
  }
}

export async function stripeWebhook(req, res, next) {
  let event;
  try {
    const signature = req.get("stripe-signature");
    if (!Buffer.isBuffer(req.body) || typeof signature !== "string") {
      return res.status(400).json({
        success: false,
        message: "Invalid Stripe webhook request.",
      });
    }

    event = stripeGateway.constructWebhookEvent(req.body, signature);
  } catch (error) {
    const statusCode =
      error instanceof ApiError ? error.statusCode : 400;
    return res.status(statusCode).json({
      success: false,
      message:
        statusCode === 503
          ? error.message
          : "Invalid Stripe webhook signature.",
    });
  }

  try {
    await processStripeEvent(event);
    return res.status(200).json({ received: true });
  } catch (error) {
    console.error(
      "Stripe webhook processing failed:",
      error?.name || "UnknownError"
    );
    return next(new ApiError(500, "Unable to process Stripe webhook."));
  }
}

export async function getPaymentResult(req, res, next, result) {
  try {
    const customerId = req.user?.id;
    if (!isValidObjectId(customerId)) {
      throw new ApiError(401, "Unauthorized: authentication required.");
    }

    const sessionId = req.query?.session_id;
    const orderId = req.query?.order_id;
    let order;

    if (sessionId !== undefined) {
      if (!isValidCheckoutSessionId(sessionId)) {
        throw new ApiError(400, "Invalid Stripe Checkout Session ID.");
      }
      order = await Order.findOne({
        stripeCheckoutSessionId: sessionId,
        customerId,
        paymentMethod: PAYMENT_METHODS.STRIPE,
      });
    } else if (orderId !== undefined) {
      if (!isValidObjectId(orderId)) {
        throw new ApiError(400, "Invalid orderId.");
      }
      order = await Order.findOne({
        _id: orderId,
        customerId,
        paymentMethod: PAYMENT_METHODS.STRIPE,
      });
    } else {
      throw new ApiError(400, "session_id or order_id is required.");
    }

    if (!order) {
      throw new ApiError(404, "Payment order not found.");
    }

    return res.status(200).json({
      success: true,
      message: "Payment state is determined by Stripe webhook confirmation.",
      data: {
        callback: result,
        orderId: String(order._id),
        orderNumber: order.orderNumber,
        orderStatus: order.status,
        paymentStatus: order.paymentStatus,
        order: {
          ...order.toPublicJSON(),
          isDirectPurchase: order.paymentMethod === PAYMENT_METHODS.STRIPE && !order.stripeCartId,
        },
        customer: {
          name: req.user?.name ?? order.deliveryInfo?.name ?? null,
          email: req.user?.email ?? null,
        },
      },
    });
  } catch (error) {
    if (error instanceof ApiError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    return next(new ApiError(500, "Unable to retrieve payment status."));
  }
}
