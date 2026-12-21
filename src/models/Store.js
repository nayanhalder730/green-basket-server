import mongoose from "mongoose";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^\+?[0-9][0-9\s\-()]{6,19}$/;
const URL_PATTERN = /^https?:\/\/\S+$/i;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isValidOptionalUrl(value) {
  if (value === null || value === undefined) return true;
  return typeof value === "string" && URL_PATTERN.test(value);
}

/**
 * Build a URL-safe slug from a store name. Used only when no slug is supplied.
 */
export function slugifyStoreName(value) {
  if (typeof value !== "string") return "";

  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 100);
}

const storeSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Store name is required."],
      trim: true,
      minlength: [2, "Store name must be at least 2 characters."],
      maxlength: [100, "Store name cannot exceed 100 characters."],
    },
    slug: {
      type: String,
      required: [true, "Store slug is required."],
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: [120, "Store slug cannot exceed 120 characters."],
      match: [
        SLUG_PATTERN,
        "Slug may only contain lowercase letters, numbers, and single hyphens.",
      ],
    },
    description: {
      type: String,
      required: [true, "Store description is required."],
      trim: true,
      minlength: [
        10,
        "Store description must be at least 10 characters.",
      ],
      maxlength: [2000, "Store description cannot exceed 2000 characters."],
    },
    logo: {
      type: String,
      trim: true,
      default: null,
      validate: {
        validator: isValidOptionalUrl,
        message: "Store logo must be a valid http(s) URL.",
      },
    },
    banner: {
      type: String,
      trim: true,
      default: null,
      validate: {
        validator: isValidOptionalUrl,
        message: "Store banner must be a valid http(s) URL.",
      },
    },
    address: {
      type: String,
      required: [true, "Store address is required."],
      trim: true,
      minlength: [5, "Store address must be at least 5 characters."],
      maxlength: [300, "Store address cannot exceed 300 characters."],
    },
    phone: {
      type: String,
      required: [true, "Store phone number is required."],
      trim: true,
      match: [PHONE_PATTERN, "Please provide a valid store phone number."],
    },
    email: {
      type: String,
      required: [true, "Store email is required."],
      trim: true,
      lowercase: true,
      maxlength: [254, "Store email cannot exceed 254 characters."],
      match: [EMAIL_PATTERN, "Please provide a valid store email address."],
    },
    // One manager can be assigned to at most one store. The unique index is the
    // database-level guarantee behind the controller's assignment checks.
    managerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "Store manager is required."],
      unique: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
  },
  {
    timestamps: true,
  }
);

storeSchema.index({ isActive: 1, createdAt: -1 });

storeSchema.pre("validate", function () {
  if (!this.slug && typeof this.name === "string") {
    this.slug = slugifyStoreName(this.name);
  }

  if (this.logo === "") {
    this.logo = null;
  }

  if (this.banner === "") {
    this.banner = null;
  }
});

/**
 * Safe public representation of a store. Internal Mongoose fields are omitted.
 */
storeSchema.methods.toPublicJSON = function () {
  return {
    id: String(this._id),
    name: this.name,
    slug: this.slug,
    description: this.description,
    logo: this.logo ?? null,
    banner: this.banner ?? null,
    address: this.address,
    phone: this.phone,
    email: this.email,
    managerId: this.managerId ? String(this.managerId) : null,
    isActive: this.isActive,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

storeSchema.set("toJSON", {
  transform(_doc, ret) {
    delete ret.__v;
    return ret;
  },
});

const Store = mongoose.models.Store || mongoose.model("Store", storeSchema);

export default Store;
