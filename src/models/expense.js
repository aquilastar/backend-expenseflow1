// backend/src/models/expense.js
import mongoose from "mongoose";
import { deleteReceiptFromCloudinary } from "../utils/cloudinary.js";
import AppError from "../utils/AppError.js";
import { RECURRENCE_INTERVALS, occurrenceDate } from "../utils/recurrence.js";

export const MAX_RECEIPTS = 5;

/**
 * Expense status state machine. Every status change goes through
 * expense.transitionTo() — never assign `expense.status` directly.
 *
 *   pending  → approved | rejected
 *   approved → paid
 *   rejected, paid → (final)
 */
export const EXPENSE_TRANSITIONS = {
  pending: ["approved", "rejected"],
  approved: ["paid"],
  rejected: [],
  paid: [],
};

const SELF_ACTION_MESSAGES = {
  approved: "You cannot approve your own expense",
  rejected: "You cannot reject your own expense",
  paid: "You cannot mark your own expense as paid",
};

// Helper function to validate receipts array length
function arrayLimit(val) {
  return val.length <= MAX_RECEIPTS;
}

const expenseSchema = new mongoose.Schema(
  {
    amount: {
      type: Number,
      required: [true, "Amount is required"],
      min: [0, "Amount cannot be negative"],
    },

    category: {
      type: String,
      required: [true, "Category is required"],
      enum: [
        "Office Supplies",
        "Software",
        "Hardware",
        "Travel",
        "Meals & Entertainment",
        "Marketing",
        "Utilities",
        "Rent",
        "Salaries",
        "Consulting",
        "Insurance",
        "Training",
        "Maintenance",
        "Shipping",
        "Advertising",
        "Legal",
        "Taxes",
        "Other",
      ],
    },

    department: {
      type: String,
      required: [true, "Department is required"],
      enum: [
        "Sales & Marketing",
        "Operations",
        "Technology",
        "Finance",
        "Human Resources",
        "Administration",
        "Other",
      ],
      default: "Other",
    },

    description: {
      type: String,
      required: [true, "Description is required"],
      trim: true,
      maxlength: [500, "Description cannot exceed 500 characters"],
    },

    date: {
      type: Date,
      required: true,
      default: Date.now,
    },

    vendor: {
      type: String,
      trim: true,
    },

    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: [true, "Company ID is required"],
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: [true, "User ID is required"],
    },

    createdBy: {
      type: String,
      required: true,
    },

    // Recurring expenses (rules: src/services/recurringExpenses.js).
    // true = this expense is the source of an ACTIVE series; it is set to false
    // when the series ends or is stopped. Generated copies are never recurring.
    isRecurring: {
      type: Boolean,
      default: false,
    },

    recurrenceInterval: {
      type: String,
      enum: [...RECURRENCE_INTERVALS, null],
      default: null,
    },

    // No copy is created for an occurrence after this date (optional)
    recurrenceEndDate: {
      type: Date,
      default: null,
    },

    // When the next copy is due; set automatically for new recurring expenses
    nextRunAt: {
      type: Date,
      default: null,
    },

    // Copies created so far; occurrence dates are computed from `date` and this
    // count, so monthly dates never drift (Jan 31 → Feb 28 → Mar 31)
    occurrencesCreated: {
      type: Number,
      default: 0,
    },

    // On generated copies: the source expense of the series
    seriesId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Expense",
      default: undefined,
    },

    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "paid"],
      default: "pending",
    },

    notes: {
      type: String,
      trim: true,
      maxlength: [1000, "Notes cannot exceed 1000 characters"],
    },

    attachments: [
      {
        fileName: String,
        fileUrl: String,
        uploadedAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],

    paymentMethod: {
      type: String,
      enum: ["Credit Card", "Bank Transfer", "Cash", "Check", "Other", null],
      default: null,
    },

    receiptUrl: {
      type: String,
      default: null,
    },

    receipts: {
      type: [
        {
          // Server-generated random UUID; the stored file is named after it
          fileId: {
            type: String,
          },
          // Original client filename — display metadata only, never a storage path
          fileName: {
            type: String,
            required: true,
          },
          // Legacy (pre-private receipts) public URL. No longer written or returned.
          fileUrl: {
            type: String,
          },
          fileType: {
            type: String,
            enum: ["image", "pdf"],
            required: true,
          },
          cloudinaryId: {
            type: String,
            required: true,
          },
          // "authenticated" = private, needs a signed URL; "upload" = legacy public file
          deliveryType: {
            type: String,
            enum: ["upload", "authenticated"],
            default: "upload",
          },
          resourceType: {
            type: String,
            default: "image",
          },
          format: {
            type: String,
          },
          // Legacy public thumbnail URL. No longer written or returned.
          thumbnailUrl: {
            type: String,
            default: null,
          },
          uploadedAt: {
            type: Date,
            default: Date.now,
          },
          size: {
            type: Number,
            required: true,
          },
          uploadedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
          },
        },
      ],
      validate: [arrayLimit, `{PATH} exceeds the limit of ${MAX_RECEIPTS} receipts`],
      default: [],
    },

    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    approvedAt: {
      type: Date,
    },

    paidBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    paidAt: {
      type: Date,
    },

    // Set together with status "rejected" by transitionTo(); cleared by any
    // transition that leaves "rejected". Older expenses simply lack these fields.
    rejectionReason: {
      type: String,
      trim: true,
      maxlength: [1000, "Rejection reason cannot exceed 1000 characters"],
    },

    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    rejectedAt: {
      type: Date,
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      // Never expose storage locations: clients fetch receipts through the
      // authenticated GET /api/expenses/:id/receipts/:receiptId endpoint.
      transform: (doc, ret) => {
        if (Array.isArray(ret.receipts)) {
          ret.receipts = ret.receipts.map(
            ({ fileUrl, thumbnailUrl, cloudinaryId, deliveryType, resourceType, format, ...rest }) => rest,
          );
        }
        return ret;
      },
    },
    toObject: { virtuals: true },
  },
);

// Indexes
expenseSchema.index({ companyId: 1, date: -1 });
expenseSchema.index({ companyId: 1, category: 1 });
expenseSchema.index({ companyId: 1, department: 1, date: -1 });
expenseSchema.index({ companyId: 1, department: 1, category: 1 });
expenseSchema.index({ companyId: 1, userId: 1, date: -1 });
// Budget spending (Budget.attachSpending): equality, equality, range. Replaces the old
// { companyId: 1, status: 1 } index, which is a prefix of this one.
// { userId: 1, date: -1 } was dropped: every expense query is scoped by companyId.
expenseSchema.index({ companyId: 1, status: 1, date: -1 });
// Receipt ids are unique across all expenses. Partial so expenses without
// (new-style) receipts don't all collide on a missing key.
expenseSchema.index(
  { "receipts.fileId": 1 },
  { unique: true, partialFilterExpression: { "receipts.fileId": { $exists: true } } },
);
// Recurring job: find active series that are due
expenseSchema.index(
  { nextRunAt: 1 },
  { partialFilterExpression: { isRecurring: true } },
);
// At most one copy per series per occurrence date — the database rejects
// duplicates from retries, overlapping runs or several app instances
expenseSchema.index(
  { seriesId: 1, date: 1 },
  { unique: true, partialFilterExpression: { seriesId: { $exists: true } } },
);

// New recurring expense: schedule its first copy (one interval after `date`)
expenseSchema.pre("save", function (next) {
  if (this.isNew && this.isRecurring && this.recurrenceInterval && !this.nextRunAt) {
    this.nextRunAt = occurrenceDate(this.date, this.recurrenceInterval, 1);
  }
  if (!this.isRecurring) this.nextRunAt = null;
  next();
});

// Virtual for total receipts count
expenseSchema.virtual("receiptCount").get(function () {
  return this.receipts ? this.receipts.length : 0;
});

// Virtual for checking if more receipts can be added
expenseSchema.virtual("canAddReceipts").get(function () {
  return this.receiptCount < MAX_RECEIPTS;
});

// Static methods
expenseSchema.statics.getCategoryTotals = async function (
  companyId,
  startDate,
  endDate,
) {
  const matchStage = { companyId };

  if (startDate || endDate) {
    matchStage.date = {};
    if (startDate) matchStage.date.$gte = new Date(startDate);
    if (endDate) matchStage.date.$lte = new Date(endDate);
  }

  return this.aggregate([
    { $match: matchStage },
    {
      $group: {
        _id: "$category",
        totalAmount: { $sum: "$amount" },
        count: { $sum: 1 },
        averageAmount: { $avg: "$amount" },
      },
    },
    { $sort: { totalAmount: -1 } },
  ]);
};

expenseSchema.statics.getMonthlyTotals = async function (companyId, year) {
  const startDate = new Date(year, 0, 1);
  const endDate = new Date(year, 11, 31, 23, 59, 59);

  return this.aggregate([
    {
      $match: {
        companyId,
        date: { $gte: startDate, $lte: endDate },
      },
    },
    {
      $group: {
        _id: { $month: "$date" },
        totalAmount: { $sum: "$amount" },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);
};

expenseSchema.statics.getCompanyTotal = async function (
  companyId,
  startDate,
  endDate,
) {
  const matchStage = { companyId };

  if (startDate || endDate) {
    matchStage.date = {};
    if (startDate) matchStage.date.$gte = new Date(startDate);
    if (endDate) matchStage.date.$lte = new Date(endDate);
  }

  const result = await this.aggregate([
    { $match: matchStage },
    {
      $group: {
        _id: null,
        totalAmount: { $sum: "$amount" },
        count: { $sum: 1 },
      },
    },
  ]);

  return result[0] || { totalAmount: 0, count: 0 };
};

expenseSchema.statics.findByCompany = function (companyId, options = {}) {
  const query = { companyId };

  if (options.startDate || options.endDate) {
    query.date = mongoose.trusted({});
    if (options.startDate) query.date.$gte = new Date(options.startDate);
    if (options.endDate) query.date.$lte = new Date(options.endDate);
  }

  if (options.category) query.category = options.category;
  if (options.department) query.department = options.department;
  if (options.userId) query.userId = options.userId;
  if (options.status) query.status = options.status;
  if (options.seriesId) query.seriesId = options.seriesId;

  return this.find(query).sort({ date: -1, createdAt: -1 });
};

// Instance methods

/**
 * Move the expense to `nextStatus` on behalf of `actor` (the authenticated user).
 * - 403 if the actor submitted the expense (no self-approval / self-payment)
 * - 409 if the transition is not allowed from the current status
 * - 409 if another request changed the status first (atomic conditional update)
 * Resolves to the updated expense document.
 */
/**
 * Approval rules — WHO may perform pending → approved (the state graph itself
 * is unchanged). Amounts are plain numbers in the company's currency, major
 * units (expenses carry no currency of their own).
 *
 *   expense amount                                    who may approve
 *   ------------------------------------------------  -----------------------------
 *   <= company.settings.expenseThreshold              any approver (manager or admin)
 *   >  company.settings.expenseThreshold              admins only            → 403
 *   >  approver's own user.maxApprovalAmount (if set) not that approver       → 403
 *
 * - expenseThreshold missing on an old company document → schema default (1000);
 *   explicitly null → no threshold (any approver), the behaviour before this rule.
 * - maxApprovalAmount null/missing → no personal limit (field default).
 * - Always: never your own expense, and only within your own company.
 */
const assertMayApprove = async (expense, actor) => {
  const company = await mongoose.model("Company").findOne({ _id: expense.companyId }, { settings: 1 });
  if (!company) throw new AppError("Company not found", 404);

  const threshold = company.settings?.expenseThreshold;
  if (threshold != null && expense.amount > threshold && actor.globalRole !== "admin") {
    throw new AppError(`Expenses above ${threshold} require an admin to approve`, 403);
  }

  const personalLimit = actor.maxApprovalAmount;
  if (personalLimit != null && expense.amount > personalLimit) {
    throw new AppError(`This expense exceeds your approval limit of ${personalLimit}`, 403);
  }
};

/**
 * @param {string} nextStatus
 * @param {Object} actor - the authenticated user
 * @param {{ reason?: string }} [details] - `reason` is stored when rejecting
 */
expenseSchema.methods.transitionTo = async function (nextStatus, actor, details = {}) {
  // Only people in the expense's own company can ever act on it
  if (actor.companyId?.toString() !== this.companyId.toString()) {
    throw new AppError("Access denied", 403);
  }

  const ownerId = (this.userId?._id || this.userId).toString();
  if (ownerId === actor._id.toString()) {
    throw new AppError(SELF_ACTION_MESSAGES[nextStatus] || "You cannot change your own expense", 403);
  }

  const allowed = EXPENSE_TRANSITIONS[this.status] || [];
  if (!allowed.includes(nextStatus)) {
    throw new AppError(`Cannot change expense status from ${this.status} to ${nextStatus}`, 409);
  }

  if (nextStatus === "approved") await assertMayApprove(this, actor);

  const now = new Date();
  const changes = { status: nextStatus };
  if (nextStatus === "approved") Object.assign(changes, { approvedBy: actor._id, approvedAt: now });
  if (nextStatus === "paid") Object.assign(changes, { paidBy: actor._id, paidAt: now });
  if (nextStatus === "rejected") {
    Object.assign(changes, { rejectionReason: details.reason, rejectedBy: actor._id, rejectedAt: now });
  }

  const update = { $set: changes };
  // Leaving "rejected" (e.g. a future re-submit): drop the stale reason so it
  // can't mislead the next approver. The original reason stays in the audit log.
  if (this.status === "rejected") {
    update.$unset = { rejectionReason: 1, rejectedBy: 1, rejectedAt: 1 };
  }

  // Only succeeds if nobody changed the status OR the amount since this document
  // was loaded — so the rules above were checked against what is being approved.
  // Status and reason are written together in this one atomic update.
  const updated = await this.constructor.findOneAndUpdate(
    { _id: this._id, companyId: this.companyId, status: this.status, amount: this.amount },
    update,
    { new: true, runValidators: true },
  );

  if (!updated) {
    throw new AppError("Expense was changed by another request. Reload and try again.", 409);
  }

  return updated;
};

/**
 * Atomically append receipts. The filter only matches while the expense is still
 * pending, in this company, and has room for all of them — so concurrent uploads
 * can never push the array past MAX_RECEIPTS. Resolves to null when it doesn't fit.
 */
expenseSchema.statics.pushReceipts = function (expenseId, companyId, receipts) {
  if (receipts.length === 0 || receipts.length > MAX_RECEIPTS) return Promise.resolve(null);

  return this.findOneAndUpdate(
    {
      _id: expenseId,
      companyId,
      status: "pending",
      // array index MAX - n must not exist, i.e. current length <= MAX - n
      [`receipts.${MAX_RECEIPTS - receipts.length}`]: mongoose.trusted({ $exists: false }),
    },
    { $push: { receipts: { $each: receipts } } },
    { new: true, runValidators: true },
  );
};

/**
 * Atomically remove one receipt from a pending expense in this company.
 * Resolves to the updated expense, or null if nothing matched.
 */
expenseSchema.statics.pullReceipt = function (expenseId, companyId, receiptId) {
  return this.findOneAndUpdate(
    { _id: expenseId, companyId, status: "pending", "receipts._id": receiptId },
    { $pull: { receipts: { _id: receiptId } } },
    { new: true },
  );
};

// Pre-deleteOne: clean up all receipts from Cloudinary before the document is removed
// Must use { document: true, query: false } so `this` is the document instance.
expenseSchema.pre(
  "deleteOne",
  { document: true, query: false },
  async function (next) {
    try {
      for (const receipt of this.receipts) {
        await deleteReceiptFromCloudinary(receipt.cloudinaryId, {
          type: receipt.deliveryType,
          resourceType: receipt.resourceType,
        });
      }
      next();
    } catch (error) {
      console.error("❌ Error deleting receipts from Cloudinary:", error);
      next(error);
    }
  },
);

const Expense = mongoose.model("Expense", expenseSchema);

export default Expense;
