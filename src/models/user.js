// backend/src/models/user.js
import mongoose from "mongoose";
import bcrypt from "bcrypt";

const userSchema = new mongoose.Schema(
  {
    email: {  
      type: String,
      required: true,
    },

    password: {
      type: String,
      required: true,
    },

    // Set by POST /api/auth/verify-email (or at registration via an invitation,
    // whose emailed link already proves the address). Documents created before
    // this field existed read as false. Nothing is gated on it yet.
    emailVerified: {
      type: Boolean,
      default: false,
    },

    firstName: {
      type: String,
      required: true,
      trim: true,
    },

    lastName: {
      type: String,
      required: true,
      trim: true,
    },

    phone: {
      type: String,
      trim: true,
    },

    avatar: {
      type: String,
    },

    globalRole: {
      type: String,
      enum: ["admin", "manager"],
      default: "manager",
      required: true,
    },

    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
    },

    joinedCompanyAt: {
      type: Date,
      default: null,
    },

    // ✅ ADDED: Missing isActive field
    isActive: {
      type: Boolean,
      default: true,
    },

    // Session version. Bumped atomically ($inc) on logout and on every password
    // change/reset. JWTs carry the version they were issued with (`tv`);
    // protect() rejects any token whose `tv` differs. Documents created before
    // this field existed have no value and count as 0. Never sent to clients.
    tokenVersion: {
      type: Number,
      default: 0,
    },

    passwordChangedAt: {
      type: Date,
      default: null,
    },

    // Future-proof fields for a 4 user role system
    departmentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Department",
      default: null,
    },

    canApproveExpenses: {
      type: Boolean,
      default: null, // null = use role default
    },

    // Personal cap on the expense amounts this user may approve (company
    // currency). null = unlimited. See the approval rules in src/models/expense.js.
    maxApprovalAmount: {
      type: Number,
      default: null,
      min: 0,
    },

    metadata: {
      type: Object,
      default: {},
    },

    preferences: {
      theme: {
        type: String,
        enum: ["light", "dark", "auto"],
        default: "auto",
      },
      currency: {
        type: String,
        default: "DZD",
      },
      language: {
        type: String,
        default: "en",
      },
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      // Never sent to clients, whichever endpoint serializes a user
      transform: (doc, ret) => {
        delete ret.password;
        delete ret.tokenVersion;
        delete ret.passwordChangedAt;
        return ret;
      },
    },
    toObject: { virtuals: true },
  },
);

// Virtual properties
userSchema.virtual("fullName").get(function () {
  return `${this.firstName} ${this.lastName}`;
});

userSchema.virtual("initials").get(function () {
  return `${this.firstName?.[0] || ""}${
    this.lastName?.[0] || ""
  }`.toUpperCase();
});

// Instance methods
userSchema.methods.isAdmin = function () {
  return this.globalRole === "admin";
};

userSchema.methods.canAccessCompany = function (companyId) {
  if (!companyId || !this.companyId) return false;
  return this.companyId.toString() === companyId.toString();
};

userSchema.methods.canManageCompany = function (companyId) {
  if (!this.isAdmin()) return false;
  return this.canAccessCompany(companyId);
};

userSchema.methods.assignToCompany = async function (companyId) {
  if (!companyId) {
    throw new Error("Company ID is required");
  }

  if (this.companyId && this.companyId.toString() !== companyId.toString()) {
    throw new Error("User already belongs to a company");
  }

  this.companyId = companyId;
  this.joinedCompanyAt = new Date();

  return this.save();
};

userSchema.methods.removeFromCompany = async function () {
  this.companyId = null;
  this.joinedCompanyAt = null;

  return this.save();
};

/**
 * Every password change or reset goes through here. The new hash and the
 * tokenVersion bump are written in ONE atomic update ($set + $inc), so
 * concurrent changes/logouts can't lose an increment, and every JWT issued
 * before this moment stops working.
 * Resolves to the updated user (with the new tokenVersion).
 */
userSchema.methods.setPassword = async function (newPassword) {
  return this.constructor.updatePassword({ _id: this._id }, newPassword);
};

/**
 * Same atomic password write + session revocation, for callers without a loaded
 * document (password reset). `filter` can add conditions, e.g. that the email
 * still matches; resolves to null when nothing matched.
 */
userSchema.statics.updatePassword = async function (filter, newPassword) {
  const password = await bcrypt.hash(newPassword, 12);
  return this.findOneAndUpdate(
    filter,
    { $set: { password, passwordChangedAt: new Date() }, $inc: { tokenVersion: 1 } },
    { new: true },
  );
};

/**
 * Logout: end every session of this user (all devices) by bumping tokenVersion.
 * Conditional on the caller's token still being current, so repeating a logout
 * with the same token is a no-op rather than a second bump.
 * Resolves to true if sessions were revoked, false if that token was already stale.
 */
userSchema.statics.revokeSessions = async function (userId, tokenVersionInToken) {
  const tv = tokenVersionInToken ?? 0;
  const current =
    tv === 0
      ? { $or: [{ tokenVersion: 0 }, { tokenVersion: mongoose.trusted({ $exists: false }) }] }
      : { tokenVersion: tv };
  const result = await this.updateOne({ _id: userId, ...current }, { $inc: { tokenVersion: 1 } });
  return result.modifiedCount === 1;
};

// ✅ UPDATED: Added isActive to safe object
userSchema.methods.toSafeObject = function () {
  const userObj = this.toObject();
  delete userObj.password;

  return {
    id: userObj._id?.toString(),
    email: userObj.email,
    emailVerified: userObj.emailVerified === true,
    firstName: userObj.firstName,
    lastName: userObj.lastName,
    fullName: this.fullName,
    initials: this.initials,
    phone: userObj.phone,
    avatar: userObj.avatar,
    globalRole: userObj.globalRole,
    companyId:
      userObj.companyId?._id?.toString() ||
      userObj.companyId?.toString() ||
      null,
    joinedCompanyAt: userObj.joinedCompanyAt,
    isActive: userObj.isActive, // ✅ ADDED
    preferences: userObj.preferences,
    createdAt: userObj.createdAt,
    updatedAt: userObj.updatedAt,
  };
};

userSchema.statics.findByCompany = function (companyId) {
  if (!companyId) return [];
  return this.find({ companyId }).select("-password");
};

userSchema.statics.findManagersByCompany = function (companyId) {
  if (!companyId) return [];
  return this.find({
    companyId,
    globalRole: "manager",
  }).select("-password");
};

// Middleware
userSchema.pre("save", function (next) {
  if (this.email) this.email = this.email.toLowerCase().trim();
  if (this.firstName) this.firstName = this.firstName.trim();
  if (this.lastName) this.lastName = this.lastName.trim();
  if (this.phone) this.phone = this.phone.trim();

  next();
});

// Indexes
userSchema.index({ companyId: 1 });
userSchema.index({ globalRole: 1 });
userSchema.index({ companyId: 1, globalRole: 1 });
userSchema.index({ email: 1 }, { unique: true }); // ✅ ADDED: Ensure email uniqueness
userSchema.index({ isActive: 1 }); // ✅ ADDED: Index for filtering active users

const User = mongoose.model("User", userSchema);

export default User;
