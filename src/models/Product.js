import mongoose from "mongoose";

const URL_PATTERN = /^https?:\/\/\S+$/i;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UNIT_PATTERN = /^[a-z0-9]+(?:[ .-][a-z0-9]+)*$/;

const MAX_PRODUCT_IMAGES = 10;
const MAX_IMAGE_URL_LENGTH = 2048;

function isValidImageUrl(value) {
  return (
    typeof value === "string" &&
    value.length <= MAX_IMAGE_URL_LENGTH &&
    URL_PATTERN.test(value)
  );
}

function isValidImageList(value) {
  return (
    Array.isArray(value) &&
    value.length <= MAX_PRODUCT_IMAGES &&
    value.every(isValidImageUrl)
  );
}

function isPositivePrice(value) {
  return (
    typeof value === "number" && Number.isFinite(value) && value > 0
  );
}

/**
 * Build a URL-safe slug from a product name. Used only when no slug is supplied.
 */
export function slugifyProductName(value) {
  if (typeof value !== "string") return "";

  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 150);
}

const productSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Product name is required."],
      trim: true,
      minlength: [2, "Product name must be at least 2 characters."],
      maxlength: [150, "Product name cannot exceed 150 characters."],
    },
    slug: {
      type: String,
      required: [true, "Product slug is required."],
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: [180, "Product slug cannot exceed 180 characters."],
      match: [
        SLUG_PATTERN,
        "Slug may only contain lowercase letters, numbers, and single hyphens.",
      ],
    },
    description: {
      type: String,
      required: [true, "Product description is required."],
      trim: true,
      minlength: [
        10,
        "Product description must be at least 10 characters.",
      ],
      maxlength: [2000, "Product description cannot exceed 2000 characters."],
    },
    price: {
      type: Number,
      required: [true, "Product price is required."],
      validate: {
        validator: isPositivePrice,
        message: "Product price must be a positive number.",
      },
    },
    discountPrice: {
      type: Number,
      default: null,
      validate: {
        validator: function isValidDiscountPrice(value) {
          if (value === null || value === undefined) return true;

          return (
            isPositivePrice(value) &&
            isPositivePrice(this.price) &&
            value < this.price
          );
        },
        message:
          "Discount price must be a positive number lower than the regular price.",
      },
    },
    category: {
      type: String,
      required: [true, "Product category is required."],
      trim: true,
      lowercase: true,
      minlength: [2, "Product category must be at least 2 characters."],
      maxlength: [60, "Product category cannot exceed 60 characters."],
    },
    brand: {
      type: String,
      trim: true,
      default: null,
      maxlength: [100, "Product brand cannot exceed 100 characters."],
    },
    images: {
      type: [String],
      default: [],
      validate: {
        validator: isValidImageList,
        message: `Product images must be an array of up to ${MAX_PRODUCT_IMAGES} valid http(s) URLs.`,
      },
    },
    stock: {
      type: Number,
      required: [true, "Product stock is required."],
      min: [0, "Product stock cannot be negative."],
      validate: {
        validator: Number.isInteger,
        message: "Product stock must be a whole number.",
      },
    },
    unit: {
      type: String,
      required: [true, "Product unit is required."],
      trim: true,
      lowercase: true,
      minlength: [1, "Product unit is required."],
      maxlength: [30, "Product unit cannot exceed 30 characters."],
      match: [
        UNIT_PATTERN,
        "Product unit may only contain letters, numbers, spaces, dots, or hyphens.",
      ],
    },
    storeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Store",
      required: [true, "Product store is required."],
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    isFeatured: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

// Product queries are always scoped by store and/or active status. The text
// index powers the public and manager search filters across key product fields.
productSchema.index({ storeId: 1, isActive: 1, createdAt: -1 });
productSchema.index({ isActive: 1, createdAt: -1 });
productSchema.index({ isActive: 1, category: 1, createdAt: -1 });
productSchema.index(
  { name: "text", description: "text", brand: "text" },
  {
    name: "ProductTextIndex",
    weights: { name: 10, brand: 5, description: 1 },
  }
);

productSchema.pre("validate", function () {
  if (!this.slug && typeof this.name === "string") {
    this.slug = slugifyProductName(this.name);
  }

  if (typeof this.category === "string") {
    this.category = this.category.trim().replace(/\s+/g, " ").toLowerCase();
  }

  if (typeof this.brand === "string") {
    const trimmedBrand = this.brand.trim();
    this.brand = trimmedBrand === "" ? null : trimmedBrand;
  }

  if (typeof this.unit === "string") {
    this.unit = this.unit.trim().replace(/\s+/g, " ").toLowerCase();
  }

  if (Array.isArray(this.images)) {
    this.images = this.images.map((image) =>
      typeof image === "string" ? image.trim() : image
    );
  }
});

/**
 * Safe public representation of a product. Internal Mongoose fields are omitted.
 */
productSchema.methods.toPublicJSON = function () {
  return {
    id: String(this._id),
    name: this.name,
    slug: this.slug,
    description: this.description,
    price: this.price,
    discountPrice: this.discountPrice ?? null,
    category: this.category,
    brand: this.brand ?? null,
    images: Array.isArray(this.images)
      ? this.images.map((image) => String(image))
      : [],
    stock: this.stock,
    unit: this.unit,
    storeId: this.storeId ? String(this.storeId) : null,
    isActive: this.isActive,
    isFeatured: this.isFeatured,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

productSchema.set("toJSON", {
  transform(_doc, ret) {
    delete ret.__v;
    return ret;
  },
});

const Product =
  mongoose.models.Product || mongoose.model("Product", productSchema);

export default Product;
