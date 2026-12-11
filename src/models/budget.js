// backend/src/models/budget.js
import mongoose from "mongoose";

const budgetSchema = new mongoose.Schema(
  {
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
    },

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    category: {
      type: String,
      required: true,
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

    amount: {
      type: Number,
      required: true,
      min: 0.01,
    },

    period: {
      type: String,
      required: true,
      enum: ["monthly", "quarterly", "yearly", "custom"],
      default: "monthly",
    },

    startDate: {
      type: Date,
      required: true,
      default: Date.now,
    },

    endDate: {
      type: Date,
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    name: {
      type: String,
      trim: true,
      maxLength: 100,
    },

    description: {
      type: String,
      trim: true,
      maxLength: 500,
    },

    // Not authoritative in the database: always filled in on read by
    // Budget.attachSpending() (along with `status`). Kept so the API shape is unchanged.
    currentSpending: {
      type: Number,
      default: 0,
    },

    warningThreshold: {
      type: Number,
      default: 80,
    },

    status: {
      type: String,
      enum: ["on_track", "warning", "exceeded", "inactive"],
      default: "on_track",
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

// Indexes
budgetSchema.index({ companyId: 1, isActive: 1 });
budgetSchema.index({ companyId: 1, category: 1 });
budgetSchema.index({ createdBy: 1 });

// Virtuals
budgetSchema.virtual("percentageUsed").get(function () {
  if (this.amount === 0) return 0;
  return Math.min(100, (this.currentSpending / this.amount) * 100);
});

budgetSchema.virtual("remaining").get(function () {
  return Math.max(0, this.amount - this.currentSpending);
});

budgetSchema.virtual("calculatedStatus").get(function () {
  if (!this.isActive) return "inactive";
  const percentageUsed = this.percentageUsed;
  if (percentageUsed >= 100) return "exceeded";
  if (percentageUsed >= this.warningThreshold) return "warning";
  return "on_track";
});

// Middleware
budgetSchema.pre("save", function (next) {
  this.status = this.calculatedStatus;
  next();
});

// Static methods
budgetSchema.statics.findByCompany = function (companyId, activeOnly = false) {
  const query = { companyId };
  if (activeOnly) query.isActive = true;
  return this.find(query).sort({ createdAt: -1 });
};

budgetSchema.statics.findByCategory = function (companyId, category) {
  return this.find({ companyId, category, isActive: true });
};

/**
 * Spending rule: only APPROVED and PAID expenses count toward a budget.
 * Pending and rejected expenses never do.
 */
export const SPENDING_STATUSES = ["approved", "paid"];

/**
 * Compute spending on read. Fills `currentSpending` and `status` on the given
 * budget document(s) from the source expenses — the stored values are never
 * trusted. One aggregation per company; every $match is scoped by companyId.
 * An expense counts when its category matches and startDate <= date <= endDate
 * (no endDate = open-ended). Mutates and returns the input.
 */
budgetSchema.statics.attachSpending = async function (budgets) {
  const list = (Array.isArray(budgets) ? budgets : [budgets]).filter(Boolean);
  if (list.length === 0) return budgets;

  const Expense = mongoose.model("Expense");
  const byCompany = new Map();
  for (const budget of list) {
    const key = budget.companyId.toString();
    if (!byCompany.has(key)) byCompany.set(key, []);
    byCompany.get(key).push(budget);
  }

  for (const [companyId, companyBudgets] of byCompany) {
    const facets = {};
    for (const budget of companyBudgets) {
      const date = { $gte: budget.startDate };
      if (budget.endDate) date.$lte = budget.endDate;
      facets[budget._id.toString()] = [
        { $match: { category: budget.category, date } },
        { $group: { _id: null, total: { $sum: "$amount" } } },
      ];
    }

    // Bound the scan to the budgets' combined date range so the first stage uses the
    // { companyId: 1, status: 1, date: -1 } index (equality, equality, range)
    // instead of reading every approved expense the company ever had.
    const date = { $gte: new Date(Math.min(...companyBudgets.map((b) => b.startDate.getTime()))) };
    if (companyBudgets.every((b) => b.endDate)) {
      date.$lte = new Date(Math.max(...companyBudgets.map((b) => b.endDate.getTime())));
    }

    const [totals] = await Expense.aggregate([
      {
        $match: {
          companyId: new mongoose.Types.ObjectId(companyId),
          status: { $in: SPENDING_STATUSES },
          date,
        },
      },
      { $project: { _id: 0, category: 1, date: 1, amount: 1 } },
      { $facet: facets },
    ]);

    for (const budget of companyBudgets) {
      budget.currentSpending = totals[budget._id.toString()][0]?.total || 0;
      budget.status = budget.calculatedStatus;
    }
  }

  return budgets;
};

const Budget = mongoose.model("Budget", budgetSchema);

export default Budget;
