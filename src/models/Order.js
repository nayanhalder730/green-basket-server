import mongoose from "mongoose";

export const ORDER_STATUSES = Object.freeze({
  PENDING: "pending",
  CONFIRMED: "confirmed",
  READY_FOR_DELIVERY: "ready_for_delivery",
  OUT_FOR_DELIVERY: "out_for_delivery",
  DELIVERED: "delivered",
  CANCELLED: "cancelled",
});

export const ORDER_STATUS_VALUES = Object.freeze(Object.values(ORDER_STATUSES));

export const PAYMENT_METHODS = Object.freeze({
  COD: "cod",
  STRIPE: "stripe",
});

export const PAYMENT_METHOD_VALUES = Object.freeze(
  Object.values(PAYMENT_METHODS)
);

export const PAYMENT_STATUSES = Object.freeze({
  UNPAID: "unpaid",
  PAID: "paid",
  FAILED: "failed",
  REFUNDED: "refunded",
});

export const PAYMENT_STATUS_VALUES = Object.freeze(
  Object.values(PAYMENT_STATUSES)
);

const ORDER_NUMBER_PATTERN = /^GB-\d{8}-[A-F0-9]{8}$/;
const PHONE_PATTERN = /^\+?[0-9][0-9\s\-()]{6,19}$/;

const MAX_SNAPSHOT_IMAGE_LENGTH = 2048;
const MAX_DELIVERY_ADDRESS_LENGTH = 300;
const MAX_HISTORY_NOTE_LENGTH = 500;

function isPositiveInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isPositiveMoney(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isNonNegativeMoney(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function toMinorUnits(value) {
  return Math.round(value * 100);
}

function isConsistentMoney(expected, actual) {
  return toMinorUnits(expected) === toMinorUnits(actual);
}

const orderItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: [true, "Order item product is required."],
    },
    name: {
      type: String,
      required: [true, "Order item name is required."],
      trim: true,
      maxlength: [150, "Order item name cannot exceed 150 characters."],
    },
    image: {
      type: String,
      trim: true,
      default: null,
      maxlength: [
        MAX_SNAPSHOT_IMAGE_LENGTH,
        "Order item image URL is too long.",
      ],
    },
    unit: {
      type: String,
      required: [true, "Order item unit is required."],
      trim: true,
      maxlength: [30, "Order item unit cannot exceed 30 characters."],
    },
    quantity: {
      type: Number,
      required: [true, "Order item quantity is required."],
      validate: {
        validator: isPositiveInteger,
        message: "Order item quantity must be a positive integer.",
      },
    },
    originalPrice: {
      type: Number,
      required: [true, "Order item original price is required."],
      validate: {
        validator: isPositiveMoney,
        message: "Order item original price must be a positive number.",
      },
    },
    effectiveUnitPrice: {
      type: Number,
      required: [true, "Order item effective unit price is required."],
      validate: {
        validator: isPositiveMoney,
        message: "Order item effective unit price must be a positive number.",
      },
    },
    discountPerUnit: {
      type: Number,
      default: 0,
      validate: {
        validator: isNonNegativeMoney,
        message: "Order item discount per unit cannot be negative.",
      },
    },
    discountAmount: {
      type: Number,
      default: 0,
      validate: {
        validator: isNonNegativeMoney,
        message: "Order item discount cannot be negative.",
      },
    },
    lineSubtotal: {
      type: Number,
      required: [true, "Order item line subtotal is required."],
      validate: {
        validator: isPositiveMoney,
        message: "Order item line subtotal must be a positive number.",
      },
    },
  },
  { _id: false }
);

const deliveryInfoSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Delivery customer name is required."],
      trim: true,
      minlength: [2, "Delivery customer name must be at least 2 characters."],
      maxlength: [80, "Delivery customer name cannot exceed 80 characters."],
    },
    phone: {
      type: String,
      required: [true, "Delivery contact number is required."],
      trim: true,
      maxlength: [20, "Delivery contact number cannot exceed 20 characters."],
      match: [PHONE_PATTERN, "Please provide a valid delivery contact number."],
    },
    address: {
      type: String,
      required: [true, "Delivery address is required."],
      trim: true,
      minlength: [5, "Delivery address must be at least 5 characters."],
      maxlength: [
        MAX_DELIVERY_ADDRESS_LENGTH,
        `Delivery address cannot exceed ${MAX_DELIVERY_ADDRESS_LENGTH} characters.`,
      ],
    },
  },
  { _id: false }
);

const statusHistorySchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: {
        values: ORDER_STATUS_VALUES,
        message: "Invalid order status in status history.",
      },
      required: [true, "Status history status is required."],
    },
    changedAt: {
      type: Date,
      required: [true, "Status history timestamp is required."],
      default: Date.now,
    },
    note: {
      type: String,
      trim: true,
      default: null,
      maxlength: [
        MAX_HISTORY_NOTE_LENGTH,
        `Status history note cannot exceed ${MAX_HISTORY_NOTE_LENGTH} characters.`,
      ],
    },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    orderNumber: {
      type: String,
      required: [true, "Order number is required."],
      unique: true,
      uppercase: true,
      trim: true,
      match: [ORDER_NUMBER_PATTERN, "Order number has an invalid format."],
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Order customer is required."],
    },
    storeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Store",
      required: [true, "Order store is required."],
    },
    items: {
      type: [orderItemSchema],
      validate: {
        validator(value) {
          return Array.isArray(value) && value.length > 0;
        },
        message: "Order must contain at least one item.",
      },
    },
    deliveryInfo: {
      type: deliveryInfoSchema,
      required: [true, "Delivery information is required."],
    },
    subtotal: {
      type: Number,
      required: [true, "Order subtotal is required."],
      validate: {
        validator: isPositiveMoney,
        message: "Order subtotal must be a positive number.",
      },
    },
    discountAmount: {
      type: Number,
      default: 0,
      validate: {
        validator: isNonNegativeMoney,
        message: "Order discount cannot be negative.",
      },
    },
    deliveryFee: {
      type: Number,
      default: 0,
      validate: {
        validator: isNonNegativeMoney,
        message: "Order delivery fee cannot be negative.",
      },
    },
    totalAmount: {
      type: Number,
      required: [true, "Order total amount is required."],
      validate: {
        validator: isPositiveMoney,
        message: "Order total amount must be a positive number.",
      },
    },
    paymentMethod: {
      type: String,
      enum: {
        values: PAYMENT_METHOD_VALUES,
        message: "Invalid payment method.",
      },
      default: PAYMENT_METHODS.COD,
    },
    paymentStatus: {
      type: String,
      enum: {
        values: PAYMENT_STATUS_VALUES,
        message: "Invalid payment status.",
      },
      default: PAYMENT_STATUSES.UNPAID,
    },
    transactionId: {
      type: String,
      trim: true,
      default: null,
      maxlength: [255, "Transaction ID cannot exceed 255 characters."],
    },
    stripeCheckoutKey: {
      type: String,
      default: undefined,
      maxlength: [64, "Stripe checkout key cannot exceed 64 characters."],
    },
    stripeCheckoutSessionId: {
      type: String,
      default: null,
      maxlength: [255, "Stripe Checkout Session ID is too long."],
    },
    stripeCartId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    currency: {
      type: String,
      lowercase: true,
      trim: true,
      default: null,
      match: [/^[a-z]{3}$/, "Currency must be a 3-letter ISO code."],
    },
    stripeRefundId: {
      type: String,
      default: null,
      maxlength: [255, "Stripe refund ID is too long."],
    },
    refundedAt: {
      type: Date,
      default: null,
    },
    paidAt: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: {
        values: ORDER_STATUS_VALUES,
        message: "Invalid order status.",
      },
      default: ORDER_STATUSES.PENDING,
    },
    statusHistory: {
      type: [statusHistorySchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

// Customer order history is always queried by customer and newest first.
orderSchema.index({ customerId: 1, createdAt: -1 });
// Store managers will query orders for their assigned store, optionally by
// status, newest first. The storeId prefix also serves storeId-only queries.
orderSchema.index({ storeId: 1, status: 1, createdAt: -1 });
orderSchema.index(
  { stripeCheckoutKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      paymentMethod: PAYMENT_METHODS.STRIPE,
      paymentStatus: PAYMENT_STATUSES.UNPAID,
      status: ORDER_STATUSES.PENDING,
      stripeCheckoutKey: { $type: "string" },
    },
  }
);
orderSchema.index(
  { stripeCheckoutSessionId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      stripeCheckoutSessionId: { $type: "string" },
    },
  }
);

function hasCompleteItemSnapshot(item) {
  return (
    item &&
    isPositiveInteger(item.quantity) &&
    isPositiveMoney(item.originalPrice) &&
    isPositiveMoney(item.effectiveUnitPrice) &&
    isNonNegativeMoney(item.discountPerUnit) &&
    isNonNegativeMoney(item.discountAmount) &&
    isPositiveMoney(item.lineSubtotal)
  );
}

orderSchema.pre("validate", function () {
  const items = Array.isArray(this.items) ? this.items : [];

  if (Array.isArray(this.statusHistory) && this.statusHistory.length === 0) {
    this.statusHistory.push({
      status: this.status || ORDER_STATUSES.PENDING,
      changedAt: new Date(),
      note: "Order placed.",
    });
  } else if (Array.isArray(this.statusHistory) && this.statusHistory.length > 0) {
    const latest = this.statusHistory[this.statusHistory.length - 1];
    if (latest && this.status && latest.status !== this.status) {
      this.invalidate(
        "statusHistory",
        "The latest status history entry must match the current order status."
      );
    }
  }

  if (items.length > 0 && items.every(hasCompleteItemSnapshot)) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      const expectedDiscountPerUnit =
        item.originalPrice - item.effectiveUnitPrice;

      if (
        item.effectiveUnitPrice > item.originalPrice ||
        !isConsistentMoney(expectedDiscountPerUnit, item.discountPerUnit)
      ) {
        this.invalidate(
          "items",
          `Order item ${index + 1} has inconsistent discount values.`
        );
        break;
      }

      if (
        !isConsistentMoney(
          item.discountPerUnit * item.quantity,
          item.discountAmount
        ) ||
        !isConsistentMoney(
          item.effectiveUnitPrice * item.quantity,
          item.lineSubtotal
        )
      ) {
        this.invalidate(
          "items",
          `Order item ${index + 1} has inconsistent line totals.`
        );
        break;
      }
    }

    const financialsAreNumbers = [
      this.subtotal,
      this.discountAmount,
      this.deliveryFee,
      this.totalAmount,
    ].every((value) => typeof value === "number" && Number.isFinite(value));

    if (financialsAreNumbers) {
      let expectedSubtotalMinor = 0;
      let expectedDiscountMinor = 0;

      for (const item of items) {
        expectedSubtotalMinor +=
          toMinorUnits(item.originalPrice) * item.quantity;
        expectedDiscountMinor +=
          toMinorUnits(item.discountPerUnit) * item.quantity;
      }

      const expectedTotalMinor =
        expectedSubtotalMinor -
        expectedDiscountMinor +
        toMinorUnits(this.deliveryFee);

      if (
        toMinorUnits(this.subtotal) !== expectedSubtotalMinor ||
        toMinorUnits(this.discountAmount) !== expectedDiscountMinor ||
        toMinorUnits(this.totalAmount) !== expectedTotalMinor
      ) {
        this.invalidate(
          "totalAmount",
          "Order totals do not match the order items and delivery fee."
        );
      }
    }
  }
});

/**
 * Safe public representation of an order, including immutable product and
 * delivery snapshots. Internal Mongoose fields are omitted.
 */
orderSchema.methods.toPublicJSON = function () {
  const items = Array.isArray(this.items) ? this.items : [];
  const history = Array.isArray(this.statusHistory) ? this.statusHistory : [];

  return {
    id: String(this._id),
    orderNumber: this.orderNumber,
    customerId: this.customerId ? String(this.customerId) : null,
    storeId: this.storeId ? String(this.storeId) : null,
    items: items.map((item) => ({
      productId: String(item.productId),
      name: item.name,
      image: item.image ?? null,
      unit: item.unit,
      quantity: item.quantity,
      originalPrice: item.originalPrice,
      effectiveUnitPrice: item.effectiveUnitPrice,
      discountPerUnit: item.discountPerUnit ?? 0,
      discountAmount: item.discountAmount ?? 0,
      lineSubtotal: item.lineSubtotal,
    })),
    deliveryInfo: {
      name: this.deliveryInfo?.name ?? null,
      phone: this.deliveryInfo?.phone ?? null,
      address: this.deliveryInfo?.address ?? null,
    },
    subtotal: this.subtotal,
    discountAmount: this.discountAmount ?? 0,
    deliveryFee: this.deliveryFee ?? 0,
    totalAmount: this.totalAmount,
    paymentMethod: this.paymentMethod,
    paymentStatus: this.paymentStatus,
    transactionId: this.transactionId ?? null,
    paidAt: this.paidAt ?? null,
    ...(this.currency ? { currency: this.currency } : {}),
    ...(this.refundedAt ? { refundedAt: this.refundedAt } : {}),
    status: this.status,
    statusHistory: history.map((entry) => ({
      status: entry.status,
      changedAt: entry.changedAt,
      note: entry.note ?? null,
    })),
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

orderSchema.set("toJSON", {
  transform(_doc, ret) {
    delete ret.__v;
    delete ret.stripeCheckoutKey;
    delete ret.stripeCheckoutSessionId;
    delete ret.stripeCartId;
    delete ret.stripeRefundId;
    return ret;
  },
});

const Order =
  mongoose.models.Order || mongoose.model("Order", orderSchema);

export default Order;
