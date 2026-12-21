import mongoose from "mongoose";

function isPositiveInteger(value) {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
  );
}

const cartItemSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: [true, "Cart item product is required."],
    },
    quantity: {
      type: Number,
      required: [true, "Cart item quantity is required."],
      validate: {
        validator: isPositiveInteger,
        message: "Cart item quantity must be a positive integer.",
      },
    },
  },
  { _id: false }
);

const cartSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Cart user is required."],
      // Database-level guarantee that each customer has at most one cart.
      unique: true,
    },
    storeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Store",
      default: null,
    },
    // Only product references and quantities are stored. Prices, line totals,
    // and subtotals are always calculated from the Product collection at read
    // time so a cart can never hold client-controlled or stale pricing.
    items: {
      type: [cartItemSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

// Supports reverse lookups by product (e.g. checking cart references before a
// product is removed or reassigned). userId uniqueness is indexed by `unique`.
cartSchema.index({ "items.productId": 1 });

cartSchema.pre("validate", function () {
  const items = Array.isArray(this.items) ? this.items : [];

  const seenProductIds = new Set();
  let hasDuplicateProduct = false;
  for (const item of items) {
    if (!item?.productId) continue;
    const key = String(item.productId);
    if (seenProductIds.has(key)) {
      hasDuplicateProduct = true;
    }
    seenProductIds.add(key);
  }

  if (hasDuplicateProduct) {
    this.invalidate("items", "Cart cannot contain duplicate products.");
  }

  if (items.length === 0) {
    // An empty cart is not tied to any store.
    this.storeId = null;
    return;
  }

  if (!this.storeId) {
    this.invalidate(
      "storeId",
      "Cart store is required when cart items are present."
    );
  }
});

/**
 * Safe public representation of a cart. This exposes only stored references
 * and quantities; enriched product/store details and DB-calculated pricing are
 * assembled by the cart controller.
 */
cartSchema.methods.toPublicJSON = function () {
  const items = Array.isArray(this.items) ? this.items : [];

  return {
    id: String(this._id),
    userId: this.userId ? String(this.userId) : null,
    storeId: this.storeId ? String(this.storeId) : null,
    items: items.map((item) => ({
      productId: String(item.productId),
      quantity: item.quantity,
    })),
    itemCount: items.reduce(
      (total, item) =>
        total + (isPositiveInteger(item.quantity) ? item.quantity : 0),
      0
    ),
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

cartSchema.set("toJSON", {
  transform(_doc, ret) {
    delete ret.__v;
    return ret;
  },
});

const Cart = mongoose.models.Cart || mongoose.model("Cart", cartSchema);

export default Cart;
