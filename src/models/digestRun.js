// backend/src/models/digestRun.js
//
// One document per weekly digest email: the unique `key`
// (digest:<companyId>:<userId>:<isoWeek>) is claimed BEFORE sending, so a retry,
// a second trigger, or a second app instance can never send the same digest twice.
import mongoose from "mongoose";

const digestRunSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
    },

    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    // ISO week of the period covered, e.g. "2026-W49"
    week: {
      type: String,
      required: true,
    },

    sentAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

digestRunSchema.index({ key: 1 }, { unique: true });
digestRunSchema.index({ companyId: 1, week: 1 });
// Records are only needed to stop duplicates; keep them ~90 days
digestRunSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 });

const DigestRun = mongoose.model("DigestRun", digestRunSchema);

export default DigestRun;
