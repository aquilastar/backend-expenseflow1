// backend/src/controllers/companyController.js
import mongoose from "mongoose";
import Company from "../models/company.js";
import User from "../models/user.js";
import { auditLogger, logAction } from "../utils/auditLogger.js";
import { countCompanyData, deleteCompanyCascade } from "../services/companyDeletion.js";
import { runWeeklyDigest } from "../services/weeklyDigest.js";
import { runRecurringExpenses } from "../services/recurringExpenses.js";
import catchAsync from "../utils/catchAsync.js";
import AppError from "../utils/AppError.js";

// GET /api/companies
export const getMyCompany = catchAsync(async (req, res, next) => {
  const companyId = req.user.companyId;

  if (!companyId) {
    return res.json({ success: true, company: null, message: "No company assigned" });
  }

  const company = await Company.findById(companyId)
    .populate("adminId", "firstName lastName email avatar")
    .populate("managerIds", "firstName lastName email avatar");

  if (!company) return next(new AppError("Company not found", 404));

  res.json({ success: true, company, userRole: req.user.globalRole, canManage: req.user.isAdmin() });
});

// GET /api/companies/:id
export const getCompany = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  if (!req.user.canAccessCompany(id)) {
    return next(new AppError("Access denied to this company", 403));
  }

  const company = await Company.findById(id)
    .populate("adminId", "firstName lastName email avatar")
    .populate("managerIds", "firstName lastName email avatar");

  if (!company) return next(new AppError("Company not found", 404));

  res.json({ success: true, company, userRole: req.user.globalRole, canManage: req.user.isAdmin() });
});

// POST /api/companies
export const createCompany = catchAsync(async (req, res, next) => {
  const { name, industry, currency, description, logo, email, phone, website, address } = req.validated.body;

  if (req.user.companyId) return next(new AppError("You already have a company", 400));

  const company = await Company.create({
    name,
    industry,
    currency: currency || "DZD",
    description,
    logo,
    email,
    phone,
    website,
    address,
    adminId: req.user._id,
    managerIds: [],
    isActive: true,
    settings: {
      defaultCurrency: currency || "DZD",
      budgetAlerts: true,
      expenseApprovalRequired: false,
      expenseThreshold: 1000,
    },
  });

  await req.user.assignToCompany(company._id);

  await auditLogger.companyCreated(company._id, req.user._id, {
    name: company.name,
    industry: company.industry,
    currency: company.currency,
  });

  console.log("✅ Company created:", { companyId: company._id, adminId: req.user._id });

  res.status(201).json({ success: true, message: "Company created successfully", company });
});

// PUT /api/companies/:id
export const updateCompany = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  if (!req.user.canManageCompany(id)) return next(new AppError("You can only update your own company", 403));

  const { name, industry, currency, description, logo, email, phone, website, address, taxId, registrationNumber, fiscalYearStart, settings } = req.validated.body;

  const company = await Company.findById(id);
  if (!company) return next(new AppError("Company not found", 404));

  const changes = {};
  if (name && name !== company.name) { changes.name = { from: company.name, to: name }; company.name = name; }
  if (industry && industry !== company.industry) { changes.industry = { from: company.industry, to: industry }; company.industry = industry; }
  if (currency && currency !== company.currency) { changes.currency = { from: company.currency, to: currency }; company.currency = currency; }
  if (description !== undefined && description !== company.description) { changes.description = { from: company.description, to: description }; company.description = description; }
  if (logo !== undefined && logo !== company.logo) { changes.logo = { from: company.logo, to: logo }; company.logo = logo; }
  if (email !== undefined && email !== company.email) { changes.email = { from: company.email, to: email }; company.email = email; }
  if (phone !== undefined && phone !== company.phone) { changes.phone = { from: company.phone, to: phone }; company.phone = phone; }
  if (website !== undefined && website !== company.website) { changes.website = { from: company.website, to: website }; company.website = website; }
  if (address !== undefined && address !== company.address) { changes.address = { from: company.address, to: address }; company.address = address; }
  if (taxId !== undefined && taxId !== company.taxId) { changes.taxId = { from: company.taxId, to: taxId }; company.taxId = taxId; }
  if (registrationNumber !== undefined && registrationNumber !== company.registrationNumber) {
    changes.registrationNumber = { from: company.registrationNumber, to: registrationNumber };
    company.registrationNumber = registrationNumber;
  }
  if (fiscalYearStart !== undefined && fiscalYearStart !== company.fiscalYearStart) {
    changes.fiscalYearStart = { from: company.fiscalYearStart, to: fiscalYearStart };
    company.fiscalYearStart = fiscalYearStart;
  }
  if (settings) {
    changes.settings = { from: company.settings, to: { ...company.settings, ...settings } };
    company.settings = { ...company.settings, ...settings };
  }

  await company.save();

  if (Object.keys(changes).length > 0) {
    await auditLogger.companyUpdated(company._id, req.user._id, changes);
  }

  res.json({ success: true, message: "Company updated successfully", company });
});

// DELETE /api/companies/:id             soft delete (sets deletedAt; restorable)
// DELETE /api/companies/:id?force=true  permanent cascading delete (src/services/companyDeletion.js)
// DELETE /api/companies/:id?dryRun=true counts of what a permanent delete would remove
// Owner admin only.
export const deleteCompany = catchAsync(async (req, res, next) => {
  const { id } = req.params;
  const dryRun = req.query.dryRun === "true";

  if (!req.user.canManageCompany(id)) return next(new AppError("You can only delete your own company", 403));

  const company = await Company.findById(id);
  if (!company) return next(new AppError("Company not found", 404));
  if (!company.isAdmin(req.user._id)) return next(new AppError("Only the company owner can delete it", 403));

  // Preview of a permanent delete
  if (dryRun) {
    const wouldDelete = await countCompanyData(company._id);
    return res.json({ success: true, dryRun: true, wouldDelete });
  }

  // Default: SOFT delete — data is kept and the company can be restored
  if (req.query.force !== "true") {
    const deletedAt = new Date();
    const result = await Company.updateOne(
      { _id: company._id, deletedAt: null },
      { $set: { deletedAt, deletedBy: req.user._id, isActive: false } },
    );
    if (result.modifiedCount === 0) return next(new AppError("Company is already deleted", 409));

    await logAction({
      action: "DELETE",
      entity: "Company",
      entityId: company._id,
      userId: req.user._id,
      companyId: company._id,
      details: { name: company.name, soft: true },
    });

    return res.json({
      success: true,
      message: "Company deactivated. Restore it with POST /api/companies/:id/restore.",
      company: { id: company._id, deletedAt },
    });
  }

  // ?force=true: permanent cascading delete (owner only, explicit opt-in)
  const summary = await deleteCompanyCascade(company._id);

  // Written after the cascade; audit logs are kept as the record of what happened
  await logAction({
    action: "DELETE",
    entity: "Company",
    entityId: company._id,
    userId: req.user._id,
    companyId: company._id,
    details: { name: company.name, ...summary },
  });

  console.log("✅ Company deleted:", { companyId: id, ...summary.deleted, files: summary.files });

  res.json({
    success: true,
    message: "Company deleted successfully",
    deleted: summary.deleted,
    files: summary.files,
  });
});

// GET /api/companies/:id/managers
export const getManagers = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  if (!req.user.canAccessCompany(id)) return next(new AppError("Access denied to this company", 403));

  const managers = await User.findManagersByCompany(id);

  res.json({ success: true, managers, count: managers.length });
});

// GET /api/companies/:id/users
export const getCompanyUsers = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  if (!req.user.canAccessCompany(id)) return next(new AppError("Access denied to this company", 403));

  const users = await User.findByCompany(id);

  res.json({ success: true, users, count: users.length });
});

// POST /api/companies/:id/weekly-digest  (admin: send last week's digest now)
// Same idempotent code path as the scheduled job: recipients who already got
// this week's digest are skipped, so it is safe to call repeatedly.
export const sendWeeklyDigestNow = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  if (!req.user.canManageCompany(id)) return next(new AppError("You can only send the digest for your own company", 403));

  const summary = await runWeeklyDigest({ companyId: id });

  res.json({ success: true, message: "Weekly digest processed", summary });
});

// POST /api/companies/:id/recurring-expenses/run  (admin: create due recurring copies now)
// Same idempotent code path as the scheduled job; safe to call repeatedly.
export const runRecurringExpensesNow = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  if (!req.user.canManageCompany(id)) return next(new AppError("You can only run this for your own company", 403));

  const summary = await runRecurringExpenses({ companyId: id });

  res.json({ success: true, message: "Recurring expenses processed", summary });
});

// POST /api/companies/:id/restore  (owner admin; undoes a soft delete)
export const restoreCompany = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  if (!req.user.canManageCompany(id)) return next(new AppError("You can only restore your own company", 403));

  const company = await Company.findById(id);
  if (!company) return next(new AppError("Company not found", 404));
  if (!company.isAdmin(req.user._id)) return next(new AppError("Only the company owner can restore it", 403));

  const restored = await Company.findOneAndUpdate(
    { _id: company._id, deletedAt: mongoose.trusted({ $ne: null }) },
    { $set: { deletedAt: null, isActive: true, restoredAt: new Date(), restoredBy: req.user._id } },
    { new: true },
  );
  if (!restored) return next(new AppError("Company is not deleted", 409));

  await logAction({
    action: "UPDATE",
    entity: "Company",
    entityId: company._id,
    userId: req.user._id,
    companyId: company._id,
    details: { action: "restored" },
  });

  res.json({ success: true, message: "Company restored", company: restored });
});
