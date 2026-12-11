// backend/src/models/verificationToken.js
//
// Single-use, expiring tokens for emailed links (password reset, email
// verification). Only the SHA-256 hash of a token is stored; the raw token
// exists only in the emailed link. See src/services/tokens.js.
import mongoose from "mongoose";

export const TOKEN_TYPES = ["password_reset", "email_verify"];

const verificationTokenSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    type: {
      type: String,
      enum: TOKEN_TYPES,
      required: true,
    },

    tokenHash: {
      type: String,
      required: true,
    },

    // Address the link was sent to. Consumers check it still matches the
    // user's current email, so a link can't be used after an email change.
    email: {
      type: String,
      required: true,
    },

    expiresAt: {
      type: Date,
      required: true,
    },

    // Set when consumed; the token is unusable from then on
    usedAt: {
      type: Date,
      default: null,
    },

    requestedIp: {
      type: String,
      default: null,
    },

    userAgent: {
      type: String,
      default: null,
    },
  },
  { timestamps: true },
);

verificationTokenSchema.index({ tokenHash: 1 }, { unique: true });
// At most one live token per user and flow: issuing a new one replaces the old
// one in a single atomic upsert, so only the latest link works.
verificationTokenSchema.index({ userId: 1, type: 1 }, { unique: true });
// MongoDB purges documents once expiresAt has passed (checked about once a minute)
verificationTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const VerificationToken = mongoose.model("VerificationToken", verificationTokenSchema);

export default VerificationToken;
