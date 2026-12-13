// backend/src/models/company.js
import mongoose from "mongoose";

const companySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },

    industry: {
      type: String,
      required: true,
    },

    adminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    managerIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
      },
    ],

    currency: {
      type: String,
      default: "DZD",
    },

    description: {
      type: String,
      trim: true,
    },

    logo: {
      type: String,
    },

    email: {
      type: String,
      lowercase: true,
      trim: true,
    },

    phone: {
      type: String,
      trim: true,
    },

    website: {
      type: String,
      trim: true,
    },

    address: {
      type: String,
      trim: true,
    },

    taxId: {
      type: String,
      trim: true,
    },

    registrationNumber: {
      type: String,
      trim: true,
    },

    fiscalYearStart: {
      type: Number,
      min: 1,
      max: 12,
      default: 1,
    },

    settings: {
      defaultCurrency: {
        type: String,
        default: "DZD",
      },
      budgetAlerts: {
        type: Boolean,
        default: true,
      },
      expenseApprovalRequired: {
        type: Boolean,
        default: false,
      },
      // Expenses above this amount (company currency) need an admin to approve.
      // null = no threshold. See the approval rules in src/models/expense.js.
      expenseThreshold: {
        type: Number,
        default: 1000,
        min: 0,
      },
    },

    // Kept in sync with deletedAt (false while soft-deleted); deletedAt is canonical
    isActive: {
      type: Boolean,
      default: true,
    },

    // Soft delete: null = active. While set, members get 403 on company data
    // (auth middleware) and scheduled jobs skip the company. Restorable.
    deletedAt: {
      type: Date,
      default: null,
    },

    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    restoredAt: {
      type: Date,
      default: null,
    },

    restoredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  },
);

// Indexes
companySchema.index({ adminId: 1 });
companySchema.index({ name: 1 });
companySchema.index({ isActive: 1 });
// Jobs list soft-deleted companies to skip them
companySchema.index({ deletedAt: 1 });

// Instance methods
companySchema.methods.addManager = async function (managerId) {
  if (!this.managerIds.includes(managerId)) {
    this.managerIds.push(managerId);
    return this.save();
  }
  return this;
};

companySchema.methods.removeManager = async function (managerId) {
  this.managerIds = this.managerIds.filter(
    (id) => id.toString() !== managerId.toString(),
  );
  return this.save();
};

companySchema.methods.isAdmin = function (userId) {
  return this.adminId.toString() === userId.toString();
};

const Company = mongoose.model("Company", companySchema);

export default Company;
