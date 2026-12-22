import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import {
  ALL_USER_ROLES,
  AUTH_PROVIDERS,
  BCRYPT_SALT_ROUNDS,
  MIN_PASSWORD_LENGTH,
  USER_ROLES,
} from "../utils/constants.js";

const refreshTokenSchema = new mongoose.Schema(
  {
    tokenHash: {
      type: String,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

// Bounded record of recent refresh-token rotations. Each entry lets the
// refresh endpoint tell a benign delayed duplicate apart from a genuine replay
// attack without storing the raw token anywhere. Entries are pruned by age
// (REFRESH_TOKEN_REUSE_GRACE_MS) and capped in number on every rotation.
const rotatedRefreshTokenSchema = new mongoose.Schema(
  {
    tokenHash: {
      type: String,
      required: true,
    },
    replacedByTokenHash: {
      type: String,
      required: true,
    },
    rotatedAt: {
      type: Date,
      required: true,
    },
  },
  { _id: false }
);

function sanitizeUserTransform(_doc, ret) {
  delete ret.passwordHash;
  delete ret.passwordResetTokenHash;
  delete ret.passwordResetExpiresAt;
  delete ret.passwordChangedAt;
  delete ret.refreshTokens;
  delete ret.recentRefreshRotations;
  delete ret.__v;
  return ret;
}

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Name is required."],
      trim: true,
      minlength: [2, "Name must be at least 2 characters."],
      maxlength: [80, "Name cannot exceed 80 characters."],
    },
    email: {
      type: String,
      required: [true, "Email is required."],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Please provide a valid email address."],
    },
    passwordHash: {
      type: String,
      default: null,
      select: false,
    },
    passwordResetTokenHash: {
      type: String,
      default: null,
      select: false,
    },
    passwordResetExpiresAt: {
      type: Date,
      default: null,
      select: false,
    },
    passwordChangedAt: {
      type: Date,
      default: null,
      select: false,
    },
    authProvider: {
      type: String,
      enum: Object.values(AUTH_PROVIDERS),
      default: AUTH_PROVIDERS.LOCAL,
    },
    googleId: {
      type: String,
      unique: true,
      sparse: true,
      default: undefined,
    },
    avatarUrl: {
      type: String,
      trim: true,
      default: null,
    },
    phone: {
      type: String,
      trim: true,
      default: null,
    },
    role: {
      type: String,
      enum: ALL_USER_ROLES,
      default: USER_ROLES.CUSTOMER,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    assignedStoreId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Store",
      default: null,
    },
    refreshTokens: {
      type: [refreshTokenSchema],
      default: [],
      select: false,
    },
    recentRefreshRotations: {
      type: [rotatedRefreshTokenSchema],
      default: [],
      select: false,
    },
  },
  {
    timestamps: true,
    toJSON: { transform: sanitizeUserTransform },
    toObject: { transform: sanitizeUserTransform },
  }
);

userSchema.pre("validate", function () {
  // Prevent storing null in a sparse unique index so multiple local users never collide.
  if (this.googleId === null || this.googleId === "") {
    this.googleId = undefined;
  }

  if (
    (this.authProvider === AUTH_PROVIDERS.LOCAL ||
      this.authProvider === AUTH_PROVIDERS.BOTH) &&
    !this.passwordHash
  ) {
    this.invalidate(
      "passwordHash",
      "Password hash is required for local authentication accounts."
    );
  }

  if (
    (this.authProvider === AUTH_PROVIDERS.GOOGLE ||
      this.authProvider === AUTH_PROVIDERS.BOTH) &&
    !this.googleId
  ) {
    this.invalidate(
      "googleId",
      "Google account ID is required for Google authentication accounts."
    );
  }
});

/**
 * Hash a plaintext password using bcryptjs.
 */
userSchema.statics.hashPassword = async function (plainPassword) {
  if (
    typeof plainPassword !== "string" ||
    plainPassword.length < MIN_PASSWORD_LENGTH
  ) {
    throw new Error(
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`
    );
  }

  return bcrypt.hash(plainPassword, BCRYPT_SALT_ROUNDS);
};

/**
 * Hash and set passwordHash on the user document.
 */
userSchema.methods.setPassword = async function (plainPassword) {
  this.passwordHash = await mongoose.model("User").hashPassword(plainPassword);
};

/**
 * Compare a candidate plaintext password against stored passwordHash.
 */
userSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.passwordHash || typeof candidatePassword !== "string") {
    return false;
  }

  return bcrypt.compare(candidatePassword, this.passwordHash);
};

/**
 * Return a safe public representation of the user with sensitive fields stripped.
 */
userSchema.methods.toPublicJSON = function () {
  return {
    id: String(this._id),
    name: this.name,
    email: this.email,
    authProvider: this.authProvider,
    avatarUrl: this.avatarUrl,
    phone: this.phone,
    role: this.role,
    isActive: this.isActive,
    assignedStoreId: this.assignedStoreId ? String(this.assignedStoreId) : null,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

const User = mongoose.models.User || mongoose.model("User", userSchema);

export default User;
