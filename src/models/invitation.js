// backend/src/models/invitation.js
import mongoose from "mongoose";
import crypto from "crypto";

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const RESEND_COOLDOWN_MS = 60 * 1000; // at most one resend per minute per invitation

/** SHA-256 of a raw token. Tokens are 256-bit random, so no salt is needed. */
export const hashInvitationToken = (token) =>
  crypto.createHash("sha256").update(String(token)).digest("hex");

const invitationSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
    },

    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },

    invitedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    role: {
      type: String,
      enum: ["manager"],
      default: "manager",
      required: true,
    },

    // Only the hash is stored. The raw token exists in memory just long enough
    // to be emailed / returned to the inviting admin, and is never logged.
    tokenHash: {
      type: String,
      required: true,
    },

    status: {
      type: String,
      enum: ["pending", "accepted", "expired", "revoked"],
      default: "pending",
    },

    expiresAt: {
      type: Date,
      required: true,
      default: () => new Date(Date.now() + INVITATION_TTL_MS),
    },

    lastSentAt: {
      type: Date,
      default: null,
    },

    resendCount: {
      type: Number,
      default: 0,
    },

    message: {
      type: String,
      maxlength: 500,
    },

    acceptedAt: {
      type: Date,
    },

    acceptedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (doc, ret) => {
        delete ret.tokenHash;
        return ret;
      },
    },
    toObject: { virtuals: true },
  },
);

// Indexes
invitationSchema.index({ email: 1, companyId: 1, status: 1 });
invitationSchema.index({ tokenHash: 1 }, { unique: true });
// One pending invitation per email per company (stops duplicate invitations)
invitationSchema.index(
  { email: 1, companyId: 1 },
  { unique: true, partialFilterExpression: { status: "pending" } },
);

// Virtuals
invitationSchema.virtual("isActive").get(function () {
  return this.status === "pending" && this.expiresAt > new Date();
});

invitationSchema.virtual("isExpired").get(function () {
  return this.expiresAt <= new Date();
});

// Static methods
invitationSchema.statics.generateToken = function () {
  return crypto.randomBytes(32).toString("hex");
};

/** A fresh raw token, its hash, and a new expiry. Nothing is saved. */
invitationSchema.statics.newToken = function () {
  const token = this.generateToken();
  return {
    token,
    tokenHash: hashInvitationToken(token),
    expiresAt: new Date(Date.now() + INVITATION_TTL_MS),
  };
};

/** Pending, unexpired invitation for a RAW token (compared by hash). */
invitationSchema.statics.findActiveByToken = function (token) {
  return this.findOne({
    tokenHash: hashInvitationToken(token),
    status: "pending",
    expiresAt: mongoose.trusted({ $gt: new Date() }),
  });
};

invitationSchema.statics.linkFor = function (token) {
  const baseUrl = process.env.FRONTEND_URL || "http://localhost:3000";
  return `${baseUrl}/register?token=${token}`;
};

invitationSchema.statics.findByCompany = function (companyId) {
  return this.find({ companyId }).sort({ createdAt: -1 });
};

invitationSchema.statics.findPendingByEmail = function (email, companyId) {
  return this.findOne({
    email: email.toLowerCase(),
    companyId,
    status: "pending",
  });
};

// Instance methods
invitationSchema.methods.accept = async function (userId) {
  this.status = "accepted";
  this.acceptedAt = new Date();
  this.acceptedBy = userId;
  return this.save();
};

invitationSchema.methods.revoke = async function () {
  this.status = "revoked";
  return this.save();
};

const Invitation = mongoose.model("Invitation", invitationSchema);

export default Invitation;
