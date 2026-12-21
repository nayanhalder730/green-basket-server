import mongoose from "mongoose";
import Cart from "../models/Cart.js";
import Product from "../models/Product.js";
import Store from "../models/Store.js";
import ApiError from "../utils/ApiError.js";

const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

// Upper bound on optimistic retries when a guarded cart update loses a race
// with a concurrent cart mutation.
const MAX_CART_MUTATION_ATTEMPTS = 5;

const ADD_ITEM_FIELDS = Object.freeze(["productId", "quantity"]);
const UPDATE_ITEM_FIELDS = Object.freeze(["quantity"]);

function getBody(req) {
  const body = req.body;
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function isValidObjectId(value) {
  return (
    typeof value === "string" &&
    OBJECT_ID_PATTERN.test(value) &&
    mongoose.isValidObjectId(value)
  );
}

function requireObjectId(value, fieldName) {
  if (!isValidObjectId(value)) {
    throw new ApiError(400, `Invalid or missing ${fieldName}.`);
  }
  return String(value);
}

/**
 * Resolve the authenticated customer's own id strictly from the authenticated
 * request context. No userId from params, query, or body is ever trusted.
 */
function requireCustomerId(req) {
  const userId = req.user?.id;
  if (!isValidObjectId(userId)) {
    throw new ApiError(401, "Unauthorized: authentication required.");
  }
  return String(userId);
}

/**
 * Cart request bodies are strictly whitelisted so fields such as price,
 * totals, storeId, or userId can never be mass-assigned.
 */
function assertAllowedBodyFields(body, allowedFields) {
  const unexpectedFields = Object.keys(body).filter(
    (field) => !allowedFields.includes(field)
  );

  if (unexpectedFields.length > 0) {
    throw new ApiError(
      400,
      `Unexpected field(s) in cart request: ${unexpectedFields.join(", ")}.`
    );
  }
}

function requirePositiveIntegerQuantity(value) {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw new ApiError(400, "quantity must be a positive integer.");
  }
  return value;
}

function roundCurrency(value) {
  return Math.round(value * 100) / 100;
}

function isDuplicateKeyError(error) {
  return error?.code === 11000;
}

/**
 * Map Mongoose errors to safe API errors so internal driver/model details are
 * never exposed to the client.
 */
function mapCartError(error) {
  if (error instanceof ApiError) {
    return error;
  }

  if (error?.name === "ValidationError") {
    const firstError = Object.values(error.errors || {})[0];

    // Nested cast failures contain raw Mongoose casting text; keep those generic.
    if (
      !firstError ||
      firstError.kind === "CastError" ||
      firstError.name === "CastError"
    ) {
      return new ApiError(400, "Please provide valid cart details.");
    }

    return new ApiError(
      400,
      firstError.message || "Please provide valid cart details."
    );
  }

  if (error?.name === "CastError") {
    return new ApiError(400, "Invalid cart identifier or field value.");
  }

  if (error?.name === "VersionError") {
    return new ApiError(
      409,
      "Cart was modified by another request. Please try again."
    );
  }

  if (error?.code === 11000) {
    return new ApiError(409, "A cart for this customer already exists.");
  }

  const wrapped = new ApiError(500, "Unable to complete the cart request.");
  wrapped.cause = error;
  return wrapped;
}

// ---------------------------------------------------------------------------
// Response assembly (trusted DB pricing and current availability)
// ---------------------------------------------------------------------------

function serializeStore(store) {
  if (!store) return null;

  return {
    id: String(store._id),
    name: store.name,
    slug: store.slug,
    logo: store.logo ?? null,
    isActive: store.isActive,
  };
}

function computeUnitPrice(product) {
  if (!product) return null;

  const rawPrice =
    product.discountPrice !== null && product.discountPrice !== undefined
      ? product.discountPrice
      : product.price;

  return typeof rawPrice === "number" && Number.isFinite(rawPrice)
    ? rawPrice
    : null;
}

function getUnavailableReason({ product, store, storeId, quantity }) {
  if (!product) return "PRODUCT_NOT_FOUND";
  if (!product.isActive) return "PRODUCT_INACTIVE";
  if (!store || !store.isActive) return "STORE_UNAVAILABLE";
  if (!product.storeId || String(product.storeId) !== storeId) {
    return "PRODUCT_STORE_CHANGED";
  }
  if (
    !Number.isSafeInteger(product.stock) ||
    product.stock < quantity
  ) {
    return "INSUFFICIENT_STOCK";
  }
  return null;
}

function emptyCartPayload() {
  return {
    id: null,
    storeId: null,
    store: null,
    items: [],
    itemCount: 0,
    subtotal: 0,
    hasUnavailableItems: false,
    createdAt: null,
    updatedAt: null,
  };
}

/**
 * Build the API cart view. Stored items are never silently removed: products
 * that were deleted, deactivated, reassigned, or have insufficient stock are
 * still returned, flagged as unavailable with a reason, so the customer can
 * explicitly update or remove them.
 */
async function buildCartPayload(cart) {
  if (!cart) {
    return emptyCartPayload();
  }

  const rawItems = Array.isArray(cart.items) ? cart.items : [];
  const storeId = cart.storeId ? String(cart.storeId) : null;
  const productIds = rawItems.map((item) => String(item.productId));

  const [store, products] = await Promise.all([
    storeId ? Store.findById(storeId) : Promise.resolve(null),
    productIds.length > 0
      ? Product.find({ _id: { $in: productIds } })
      : Promise.resolve([]),
  ]);

  const productsById = new Map(
    (products || []).map((product) => [String(product._id), product])
  );

  let itemCount = 0;
  let subtotal = 0;
  let hasUnavailableItems = false;

  const items = rawItems.map((item) => {
    const quantity = item.quantity;
    const product = productsById.get(String(item.productId)) ?? null;
    const unavailableReason = getUnavailableReason({
      product,
      store,
      storeId,
      quantity,
    });
    const available = unavailableReason === null;
    const unitPrice = computeUnitPrice(product);
    const lineTotal =
      unitPrice === null ? null : roundCurrency(unitPrice * quantity);

    if (!available) {
      hasUnavailableItems = true;
    }

    itemCount += quantity;
    if (lineTotal !== null) {
      subtotal += lineTotal;
    }

    return {
      productId: String(item.productId),
      quantity,
      product: product ? product.toPublicJSON() : null,
      unitPrice,
      lineTotal,
      available,
      unavailableReason,
    };
  });

  return {
    id: String(cart._id),
    storeId,
    store: serializeStore(store),
    items,
    itemCount,
    subtotal: roundCurrency(subtotal),
    hasUnavailableItems,
    createdAt: cart.createdAt ?? null,
    updatedAt: cart.updatedAt ?? null,
  };
}

// ---------------------------------------------------------------------------
// Cart endpoints (all scoped to req.user.id by route-level customer guard)
// ---------------------------------------------------------------------------

/**
 * GET /api/cart
 * Return the authenticated customer's own cart with current DB pricing and
 * product/store availability details.
 */
export async function getCart(req, res, next) {
  try {
    const userId = requireCustomerId(req);
    const cart = await Cart.findOne({ userId });

    return res.status(200).json({
      success: true,
      data: {
        cart: await buildCartPayload(cart),
      },
    });
  } catch (error) {
    return next(mapCartError(error));
  }
}

/**
 * POST /api/cart/items
 * Add an active product from an active store to the customer's cart. The first
 * item establishes the cart's store; a different store is rejected with 409.
 */
export async function addCartItem(req, res, next) {
  try {
    const userId = requireCustomerId(req);
    const body = getBody(req);

    assertAllowedBodyFields(body, ADD_ITEM_FIELDS);
    const productId = requireObjectId(body.productId, "productId");
    const quantity = requirePositiveIntegerQuantity(body.quantity);

    const product = await Product.findById(productId);
    if (!product) {
      throw new ApiError(404, "Product not found.");
    }
    if (!product.isActive) {
      throw new ApiError(409, "Product is not available.");
    }
    if (!product.storeId) {
      throw new ApiError(409, "Product store is not available.");
    }

    const storeId = String(product.storeId);
    const store = await Store.findById(storeId);
    if (!store || !store.isActive) {
      throw new ApiError(409, "This product's store is currently unavailable.");
    }

    const stock = product.stock;
    if (!Number.isSafeInteger(stock) || stock < 1) {
      throw new ApiError(409, "Insufficient stock. Only 0 available.");
    }
    if (quantity > stock) {
      throw new ApiError(409, `Insufficient stock. Only ${stock} available.`);
    }

    let cart = null;
    let itemExisted = false;

    for (
      let attempt = 0;
      attempt < MAX_CART_MUTATION_ATTEMPTS;
      attempt += 1
    ) {
      const existingCart = await Cart.findOne({ userId });

      if (!existingCart) {
        try {
          cart = await Cart.create({
            userId,
            storeId: store._id,
            items: [{ productId: product._id, quantity }],
          });
          itemExisted = false;
          break;
        } catch (error) {
          // Another request created the unique cart for this user first.
          if (isDuplicateKeyError(error)) {
            continue;
          }
          throw error;
        }
      }

      const items = Array.isArray(existingCart.items)
        ? existingCart.items
        : [];

      if (items.length === 0) {
        // Cart is empty: atomically establish its store and first item.
        const updated = await Cart.findOneAndUpdate(
          {
            _id: existingCart._id,
            userId,
            "items.0": { $exists: false },
          },
          {
            $set: {
              storeId: store._id,
              items: [{ productId: product._id, quantity }],
            },
          },
          { new: true }
        );

        if (updated) {
          cart = updated;
          itemExisted = false;
          break;
        }
        continue;
      }

      if (!existingCart.storeId) {
        throw new ApiError(
          409,
          "Cart is in an inconsistent state. Please clear your cart and try again."
        );
      }

      if (String(existingCart.storeId) !== storeId) {
        throw new ApiError(
          409,
          "Your cart can only contain products from one store at a time. Remove existing items or clear your cart before adding products from another store."
        );
      }

      const existingItem = items.find(
        (item) => String(item.productId) === String(product._id)
      );

      if (existingItem) {
        const existingQuantity = Number(existingItem.quantity);
        if (existingQuantity + quantity > stock) {
          throw new ApiError(
            409,
            `Insufficient stock. You already have ${existingQuantity} in your cart and only ${stock} available.`
          );
        }

        // Guarded atomic increment: succeeds only while the item exists and
        // the resulting quantity stays within available stock.
        const updated = await Cart.findOneAndUpdate(
          {
            _id: existingCart._id,
            userId,
            storeId: store._id,
            items: {
              $elemMatch: {
                productId: product._id,
                quantity: { $lte: stock - quantity },
              },
            },
          },
          { $inc: { "items.$.quantity": quantity } },
          { new: true }
        );

        if (updated) {
          cart = updated;
          itemExisted = true;
          break;
        }
        continue;
      }

      // Guarded push: only to the same store and only if the product has not
      // just been added by a concurrent request.
      const updated = await Cart.findOneAndUpdate(
        {
          _id: existingCart._id,
          userId,
          storeId: store._id,
          "items.productId": { $ne: product._id },
        },
        { $push: { items: { productId: product._id, quantity } } },
        { new: true }
      );

      if (updated) {
        cart = updated;
        itemExisted = false;
        break;
      }
    }

    if (!cart) {
      throw new ApiError(
        409,
        "Your cart was updated by another request. Please try again."
      );
    }

    return res.status(200).json({
      success: true,
      message: itemExisted
        ? "Cart item quantity updated."
        : "Item added to cart.",
      data: {
        cart: await buildCartPayload(cart),
      },
    });
  } catch (error) {
    return next(mapCartError(error));
  }
}

/**
 * PATCH /api/cart/items/:productId
 * Set the quantity of an item already in the customer's own cart. Product
 * availability, store status, and stock are revalidated on every update.
 */
export async function updateCartItem(req, res, next) {
  try {
    const userId = requireCustomerId(req);
    const productId = requireObjectId(req.params?.productId, "productId");
    const body = getBody(req);

    assertAllowedBodyFields(body, UPDATE_ITEM_FIELDS);
    const quantity = requirePositiveIntegerQuantity(body.quantity);

    let cart = null;

    for (
      let attempt = 0;
      attempt < MAX_CART_MUTATION_ATTEMPTS;
      attempt += 1
    ) {
      const existingCart = await Cart.findOne({ userId });
      const existingItem = existingCart?.items?.find(
        (item) => String(item.productId) === productId
      );

      if (!existingCart || !existingItem) {
        throw new ApiError(404, "Cart item not found.");
      }

      const product = await Product.findById(productId);
      if (!product || !product.isActive) {
        throw new ApiError(
          409,
          "Product is no longer available. Remove it from your cart."
        );
      }
      if (!product.storeId) {
        throw new ApiError(
          409,
          "Product store is not available. Remove it from your cart."
        );
      }

      const store = await Store.findById(String(product.storeId));
      if (!store || !store.isActive) {
        throw new ApiError(
          409,
          "This product's store is currently unavailable. Remove it from your cart."
        );
      }

      if (
        !existingCart.storeId ||
        String(existingCart.storeId) !== String(product.storeId)
      ) {
        throw new ApiError(
          409,
          "Product is no longer available from this cart's store. Remove it from your cart."
        );
      }

      const stock = product.stock;
      if (!Number.isSafeInteger(stock) || stock < 1 || quantity > stock) {
        const availableStock =
          Number.isSafeInteger(stock) && stock > 0 ? stock : 0;
        throw new ApiError(
          409,
          `Insufficient stock. Only ${availableStock} available.`
        );
      }

      // Guarded update: the stored quantity must still equal what was read so
      // a concurrent add/update is never silently overwritten.
      const currentQuantity = existingItem.quantity;
      const updated = await Cart.findOneAndUpdate(
        {
          _id: existingCart._id,
          userId,
          storeId: product.storeId,
          items: {
            $elemMatch: {
              productId: product._id,
              quantity: currentQuantity,
            },
          },
        },
        { $set: { "items.$.quantity": quantity } },
        { new: true }
      );

      if (updated) {
        cart = updated;
        break;
      }
    }

    if (!cart) {
      throw new ApiError(
        409,
        "Your cart was updated by another request. Please try again."
      );
    }

    return res.status(200).json({
      success: true,
      message: "Cart item updated successfully.",
      data: {
        cart: await buildCartPayload(cart),
      },
    });
  } catch (error) {
    return next(mapCartError(error));
  }
}

/**
 * DELETE /api/cart/items/:productId
 * Remove a single product from the customer's own cart, even if that product
 * or its store has since become inactive. The item is never auto-removed.
 */
export async function removeCartItem(req, res, next) {
  try {
    const userId = requireCustomerId(req);
    const productId = requireObjectId(req.params?.productId, "productId");

    let updated = await Cart.findOneAndUpdate(
      { userId, "items.productId": productId },
      { $pull: { items: { productId } } },
      { new: true }
    );

    if (!updated) {
      throw new ApiError(404, "Cart item not found.");
    }

    if (updated.items.length === 0 && updated.storeId) {
      // Only clear storeId if the cart is still empty at write time, so a
      // concurrent add is never stripped of its store.
      const cleared = await Cart.findOneAndUpdate(
        {
          _id: updated._id,
          userId,
          "items.0": { $exists: false },
        },
        { $set: { storeId: null } },
        { new: true }
      );

      updated = cleared ?? (await Cart.findOne({ userId })) ?? updated;
    }

    return res.status(200).json({
      success: true,
      message: "Item removed from cart.",
      data: {
        cart: await buildCartPayload(updated),
      },
    });
  } catch (error) {
    return next(mapCartError(error));
  }
}

/**
 * DELETE /api/cart
 * Clear the authenticated customer's cart. The document is retained with an
 * empty items array and a null storeId; clearing a missing or already empty
 * cart is a safe success.
 */
export async function clearCart(req, res, next) {
  try {
    const userId = requireCustomerId(req);

    const cart = await Cart.findOneAndUpdate(
      { userId },
      { $set: { storeId: null, items: [] } },
      { new: true }
    );

    return res.status(200).json({
      success: true,
      message: "Cart cleared successfully.",
      data: {
        cart: await buildCartPayload(cart),
      },
    });
  } catch (error) {
    return next(mapCartError(error));
  }
}
