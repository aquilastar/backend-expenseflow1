// backend/src/controllers/expenseController.js
import crypto from "crypto";
import Expense, { MAX_RECEIPTS } from "../models/expense.js";
import { auditLogger } from "../utils/auditLogger.js";
import { sanitizeText } from "../utils/sanitize.js";
import {
  uploadReceiptToCloudinary,
  deleteReceiptFromCloudinary,
  getReceiptDownloadUrl,
} from "../utils/cloudinary.js";
import { sendExpenseApprovedEmail, sendExpenseRejectedEmail } from "../utils/emailService.js";
import catchAsync from "../utils/catchAsync.js";
import AppError from "../utils/AppError.js";
import { exportFilter, streamExpensesCsv, MAX_EXPORT_ROWS } from "../services/expenseExport.js";

// ─── Local Helpers ────────────────────────────────────────────────────────────

const getValidDepartments = () => {
  try {
    return Expense.schema.path("department").enumValues || [];
  } catch (error) {
    console.error("Error getting departments:", error);
    return ["Sales & Marketing","Operations","Technology","Finance","Human Resources","Administration","Other"];
  }
};

// ─── Handlers ─────────────────────────────────────────────────────────────────

// POST /api/expenses
export const createExpense = catchAsync(async (req, res, next) => {
  // Validated by createExpenseSchema (required fields, positive amount, enums)
  const {
    amount, category, department, description, date, vendor, paymentMethod, receiptUrl, notes,
    isRecurring, recurrenceInterval, recurrenceEndDate,
  } = req.validated.body;

  if (!req.user.companyId) {
    return next(new AppError("You must be assigned to a company", 400));
  }

  const expense = await Expense.create({
    amount,
    category,
    department,
    description: sanitizeText(description),
    date: date || new Date(),
    vendor: sanitizeText(vendor),
    paymentMethod,
    receiptUrl,
    notes: sanitizeText(notes),
    companyId: req.user.companyId,
    userId: req.user._id,
    createdBy: req.user.fullName,
    // The model schedules the first copy (nextRunAt) for recurring expenses
    isRecurring: isRecurring === true,
    recurrenceInterval: isRecurring ? recurrenceInterval : null,
    recurrenceEndDate: isRecurring ? recurrenceEndDate ?? null : null,
  });

  await auditLogger.expenseCreated(
    expense._id,
    req.user._id,
    { amount: expense.amount, category: expense.category, department: expense.department, description: expense.description, vendor: expense.vendor },
    req.user.companyId
  );

  console.log("✅ Expense created:", { id: expense._id, amount: expense.amount, category: expense.category, department: expense.department });

  res.status(201).json({ success: true, message: "Expense created successfully", expense });
});

// GET /api/expenses/meta
export const getExpenseMeta = catchAsync(async (req, res) => {
  const categories = Expense.schema.path("category")?.enumValues || [];
  const paymentMethods = Expense.schema.path("paymentMethod")?.enumValues.filter((m) => m !== null) || [];
  const statuses = Expense.schema.path("status")?.enumValues || [];
  const departments = getValidDepartments();

  res.json({ success: true, categories, paymentMethods, statuses, departments });
});

// GET /api/expenses/summary/totals
export const getExpenseTotals = catchAsync(async (req, res) => {
  const { startDate, endDate } = req.query;

  if (!req.user.companyId) {
    return res.json({ success: true, summary: { totalAmount: 0, count: 0 } });
  }

  const summary = await Expense.getCompanyTotal(req.user.companyId, startDate, endDate);

  res.json({ success: true, summary });
});

// GET /api/expenses/summary/categories
export const getCategoryTotals = catchAsync(async (req, res) => {
  const { startDate, endDate } = req.query;

  if (!req.user.companyId) {
    return res.json({ success: true, categories: [] });
  }

  const categories = await Expense.getCategoryTotals(req.user.companyId, startDate, endDate);

  res.json({ success: true, categories });
});

// GET /api/expenses/summary/monthly
export const getMonthlyTotals = catchAsync(async (req, res) => {
  const { year = new Date().getFullYear() } = req.query;

  if (!req.user.companyId) {
    return res.json({ success: true, monthly: [] });
  }

  const monthly = await Expense.getMonthlyTotals(req.user.companyId, parseInt(year));

  res.json({ success: true, monthly });
});

// GET /api/expenses/summary/departments
export const getDepartmentTotals = catchAsync(async (req, res) => {
  const { startDate, endDate } = req.query;

  if (!req.user.companyId) {
    return res.json({ success: true, departments: [] });
  }

  const matchStage = { companyId: req.user.companyId };

  if (startDate || endDate) {
    matchStage.date = {};
    if (startDate) matchStage.date.$gte = new Date(startDate);
    if (endDate) matchStage.date.$lte = new Date(endDate);
  }

  const departments = await Expense.aggregate([
    { $match: matchStage },
    { $group: { _id: "$department", totalAmount: { $sum: "$amount" }, count: { $sum: 1 }, averageAmount: { $avg: "$amount" } } },
    { $sort: { totalAmount: -1 } },
  ]);

  res.json({ success: true, departments });
});

// GET /api/expenses
export const getExpenses = catchAsync(async (req, res, next) => {
  // Validated by listExpensesQuery (enums, dates, page >= 1, 1 <= limit <= 500)
  const { category, department, startDate, endDate, status, seriesId, page: safePage, limit: safeLimit } = req.validated.query;

  if (!req.user.companyId) {
    return res.json({ success: true, expenses: [], count: 0, total: 0 });
  }

  const options = {
    ...(startDate && { startDate }),
    ...(endDate && { endDate }),
    ...(category && { category }),
    ...(department && { department }),
    ...(status && { status }),
    ...(seriesId && { seriesId }),
  };

  const query = Expense.findByCompany(req.user.companyId, options);
  const skip = (safePage - 1) * safeLimit;

  const [expenses, total] = await Promise.all([
    query.skip(skip).limit(safeLimit),
    Expense.countDocuments(query.getQuery()),
  ]);

  res.json({ success: true, expenses, count: expenses.length, total, page: safePage, limit: safeLimit, totalPages: Math.ceil(total / safeLimit) });
});

// GET /api/expenses/:id
export const getExpense = catchAsync(async (req, res, next) => {
  // Scoped to the caller's company: another company's expense is "not found"
  const expense = await Expense.findOne({ _id: req.params.id, companyId: req.user.companyId })
    .populate("userId", "firstName lastName email avatar")
    .populate("approvedBy", "firstName lastName email")
    .populate("rejectedBy", "firstName lastName email");

  if (!expense) return next(new AppError("Expense not found", 404));

  res.json({ success: true, expense });
});

// Approved / paid / rejected expenses are locked: only pending ones can be edited
const assertEditable = (expense) => {
  if (expense.status !== "pending") {
    const label = expense.status.charAt(0).toUpperCase() + expense.status.slice(1);
    throw new AppError(`${label} expenses cannot be modified`, 409);
  }
};

const receiptAuditFields = (expense) => ({ totalReceipts: expense.receipts.length });

// PUT /api/expenses/:id
export const updateExpense = catchAsync(async (req, res, next) => {
  const expense = await Expense.findById(req.params.id);

  if (!expense) return next(new AppError("Expense not found", 404));
  if (!req.user.canAccessCompany(expense.companyId)) return next(new AppError("Access denied to this expense", 403));

  // Validated by updateExpenseSchema (all fields optional; amount positive, enums checked)
  const { amount, category, department, description, date, vendor, paymentMethod, receiptUrl, notes, status } = req.validated.body;

  if (status !== undefined && status !== null) {
    return next(new AppError("Status changes require the approve, reject or mark-paid endpoints", 403));
  }

  assertEditable(expense);

  const changes = {};
  if (amount !== undefined && amount !== expense.amount) { changes.amount = { from: expense.amount, to: amount }; expense.amount = amount; }
  if (category && category !== expense.category) { changes.category = { from: expense.category, to: category }; expense.category = category; }
  if (department && department !== expense.department) { changes.department = { from: expense.department, to: department }; expense.department = department; }
  if (description && description !== expense.description) { changes.description = { from: expense.description, to: sanitizeText(description) }; expense.description = sanitizeText(description); }
  if (date && date !== expense.date) { changes.date = { from: expense.date, to: date }; expense.date = date; }
  if (vendor !== undefined && vendor !== expense.vendor) { changes.vendor = { from: expense.vendor, to: sanitizeText(vendor) }; expense.vendor = sanitizeText(vendor); }
  if (paymentMethod !== undefined && paymentMethod !== expense.paymentMethod) { changes.paymentMethod = { from: expense.paymentMethod, to: paymentMethod }; expense.paymentMethod = paymentMethod; }
  if (receiptUrl !== undefined && receiptUrl !== expense.receiptUrl) { changes.receiptUrl = { from: expense.receiptUrl, to: receiptUrl }; expense.receiptUrl = receiptUrl; }
  if (notes !== undefined && notes !== expense.notes) { changes.notes = { from: expense.notes, to: sanitizeText(notes) }; expense.notes = sanitizeText(notes); }

  let updated = expense;
  if (Object.keys(changes).length > 0) {
    await expense.validate();
    const $set = Object.fromEntries(Object.keys(changes).map((field) => [field, expense[field]]));

    // Atomic: only applies while the expense is still pending in this company,
    // so an approval that lands between the read above and this write wins.
    updated = await Expense.findOneAndUpdate(
      { _id: expense._id, companyId: expense.companyId, status: "pending" },
      { $set },
      { new: true, runValidators: true },
    );
    if (!updated) return next(new AppError("Expense was approved or changed by another request", 409));

    await auditLogger.expenseUpdated(expense._id, req.user._id, changes, req.user.companyId);
  }

  res.json({ success: true, message: "Expense updated successfully", expense: updated });
});

// DELETE /api/expenses/:id
export const deleteExpense = catchAsync(async (req, res, next) => {
  const expenseToDelete = await Expense.findById(req.params.id);

  if (!expenseToDelete) return next(new AppError("Expense not found", 404));
  if (!req.user.canAccessCompany(expenseToDelete.companyId)) return next(new AppError("Access denied to this expense", 403));

  await auditLogger.expenseDeleted(expenseToDelete._id, req.user._id, req.user.companyId);
  await expenseToDelete.deleteOne();

  res.json({ success: true, message: "Expense deleted successfully" });
});

// POST /api/expenses/:id/approve
export const approveExpense = catchAsync(async (req, res, next) => {
  const expense = await Expense.findById(req.params.id);

  if (!expense) return next(new AppError("Expense not found", 404));
  if (!req.user.canAccessCompany(expense.companyId)) return next(new AppError("Access denied", 403));

  const approved = await expense.transitionTo("approved", req.user);

  await auditLogger.expenseApproved(
    approved._id,
    req.user._id,
    { amount: approved.amount, category: approved.category, department: approved.department, description: approved.description },
    req.user.companyId
  );

  try {
    await approved.populate("userId", "firstName lastName email");
    await sendExpenseApprovedEmail(
      approved,
      { firstName: req.user.firstName, lastName: req.user.lastName, email: req.user.email },
      approved.userId
    );
  } catch (emailError) {
    console.error("Email send failed (non-blocking):", emailError);
  }

  res.json({ success: true, message: "Expense approved successfully", expense: approved });
});

// POST /api/expenses/:id/reject
export const rejectExpense = catchAsync(async (req, res, next) => {
  // Required and trimmed by rejectExpenseSchema
  const { reason } = req.validated.body;

  // Scoped to the caller's company: another company's expense is "not found"
  const expense = await Expense.findOne({ _id: req.params.id, companyId: req.user.companyId });

  if (!expense) return next(new AppError("Expense not found", 404));

  // Stores the reason with the status change, atomically
  const rejected = await expense.transitionTo("rejected", req.user, { reason });

  await auditLogger.expenseRejected(
    rejected._id,
    req.user._id,
    { amount: rejected.amount, category: rejected.category, department: rejected.department, description: rejected.description, reason },
    req.user.companyId
  );

  try {
    await rejected.populate("userId", "firstName lastName email");
    await sendExpenseRejectedEmail(rejected, rejected.userId, reason);
  } catch (emailError) {
    console.error("Email send failed (non-blocking):", emailError);
  }

  res.json({ success: true, message: "Expense rejected successfully", expense: rejected });
});

// POST /api/expenses/:id/pay
// Same handler for POST /api/expenses/:id/mark-paid (kept for compatibility).
// All rules live in expense.transitionTo(): approved → paid only (409 otherwise),
// never by the submitter (403), atomic conditional update, sets paidBy/paidAt.
export const markExpensePaid = catchAsync(async (req, res, next) => {
  // Scoped to the caller's company: another company's expense is simply "not found"
  const expense = await Expense.findOne({ _id: req.params.id, companyId: req.user.companyId });

  if (!expense) return next(new AppError("Expense not found", 404));

  const paid = await expense.transitionTo("paid", req.user);

  await auditLogger.expenseUpdated(
    paid._id,
    req.user._id,
    { status: { from: "approved", to: "paid" }, paidAt: paid.paidAt },
    req.user.companyId
  );

  res.json({ success: true, message: "Expense marked as paid", expense: paid });
});

// POST /api/expenses/:id/receipts
export const uploadReceipts = catchAsync(async (req, res, next) => {
  const expense = await Expense.findById(req.params.id);

  if (!expense) return next(new AppError("Expense not found", 404));
  if (!req.user.canAccessCompany(expense.companyId)) return next(new AppError("Not authorized to upload receipts for this expense", 403));

  assertEditable(expense);

  if (!req.files || req.files.length === 0) return next(new AppError("No files uploaded", 400));

  // Early check only (saves pointless uploads); the real limit is enforced atomically below
  if (expense.receipts.length + req.files.length > MAX_RECEIPTS) {
    return next(new AppError(
      `Total receipts would exceed limit of ${MAX_RECEIPTS}. Current: ${expense.receipts.length}, Uploading: ${req.files.length}`,
      409
    ));
  }

  const uploadedReceipts = [];
  const uploadErrors = [];

  for (const file of req.files) {
    // Server-generated, unguessable id; the client filename is metadata only
    const fileId = crypto.randomUUID();
    try {
      const uploadResult = await uploadReceiptToCloudinary(file.buffer, fileId, expense.companyId, expense._id);

      uploadedReceipts.push({
        fileId,
        fileName: file.originalname,
        fileType: file.mimetype.startsWith("image/") ? "image" : "pdf",
        cloudinaryId: uploadResult.publicId,
        deliveryType: uploadResult.deliveryType,
        resourceType: uploadResult.resourceType,
        format: uploadResult.format,
        size: file.size,
        uploadedBy: req.user._id,
      });
    } catch (error) {
      uploadErrors.push({ fileName: file.originalname, error: error.message });
    }
  }

  if (uploadErrors.length > 0 && uploadErrors.length === req.files.length) {
    return res.status(500).json({ success: false, error: "Failed to upload receipts", details: uploadErrors });
  }

  // Roll back stored files if the database write doesn't happen
  const discardUploads = () =>
    Promise.all(
      uploadedReceipts.map((r) =>
        deleteReceiptFromCloudinary(r.cloudinaryId, { type: r.deliveryType, resourceType: r.resourceType })
      )
    );

  let updatedExpense;
  try {
    updatedExpense = await Expense.pushReceipts(expense._id, expense.companyId, uploadedReceipts);
  } catch (error) {
    await discardUploads();
    throw error;
  }

  if (!updatedExpense) {
    await discardUploads();
    return next(new AppError(
      `Receipt limit of ${MAX_RECEIPTS} reached, or the expense is no longer pending`,
      409
    ));
  }

  await auditLogger.expenseUpdated(
    expense._id,
    req.user._id,
    { receiptsAdded: uploadedReceipts.length, ...receiptAuditFields(updatedExpense) },
    req.user.companyId
  );

  const added = new Set(uploadedReceipts.map((r) => r.fileId));
  const expenseJson = updatedExpense.toJSON();

  res.status(200).json({
    success: true,
    message: `${uploadedReceipts.length} receipt(s) uploaded successfully`,
    receipts: expenseJson.receipts.filter((r) => added.has(r.fileId)),
    expense: expenseJson,
    totalReceipts: updatedExpense.receipts.length,
    remainingSlots: MAX_RECEIPTS - updatedExpense.receipts.length,
    errors: uploadErrors.length > 0 ? uploadErrors : undefined,
  });
});

// DELETE /api/expenses/:id/receipts/:receiptId
export const deleteReceipt = catchAsync(async (req, res, next) => {
  const expense = await Expense.findById(req.params.id);

  if (!expense) return next(new AppError("Expense not found", 404));
  if (!req.user.canAccessCompany(expense.companyId)) return next(new AppError("Not authorized to delete receipts for this expense", 403));

  assertEditable(expense);

  const receipt = expense.receipts.find((r) => r._id.toString() === req.params.receiptId);

  if (!receipt) return next(new AppError("Receipt not found", 404));

  // Database first, then storage: a failed storage delete leaves an orphan file,
  // never a receipt entry pointing at a deleted file.
  const updatedExpense = await Expense.pullReceipt(expense._id, expense.companyId, receipt._id);
  if (!updatedExpense) return next(new AppError("Receipt was already removed or the expense is no longer pending", 409));

  await deleteReceiptFromCloudinary(receipt.cloudinaryId, {
    type: receipt.deliveryType,
    resourceType: receipt.resourceType,
  });

  await auditLogger.expenseUpdated(
    expense._id,
    req.user._id,
    { action: "receipt_deleted", receiptId: req.params.receiptId },
    req.user.companyId
  );

  res.status(200).json({
    success: true,
    message: "Receipt deleted successfully",
    expense: updatedExpense,
    totalReceipts: updatedExpense.receipts.length,
    remainingSlots: MAX_RECEIPTS - updatedExpense.receipts.length,
  });
});

// GET /api/expenses/:id/receipts/:receiptId  (receiptId = receipt _id or fileId)
export const getReceipt = catchAsync(async (req, res, next) => {
  const expense = await Expense.findById(req.params.id);

  if (!expense) return next(new AppError("Expense not found", 404));
  if (!req.user.canAccessCompany(expense.companyId)) return next(new AppError("Not authorized to view receipts for this expense", 403));

  const receipt = expense.receipts.find(
    (r) => r._id.toString() === req.params.receiptId || r.fileId === req.params.receiptId
  );

  if (!receipt) return next(new AppError("Receipt not found", 404));

  // Short-lived signed link; the file itself is never publicly reachable
  const { url, expiresAt } = getReceiptDownloadUrl(receipt);
  const safeReceipt = expense.toJSON().receipts.find((r) => String(r._id) === String(receipt._id));

  res.status(200).json({ success: true, url, expiresAt, receipt: safeReceipt });
});

// DELETE /api/expenses/:id/recurrence  (stop a recurring series; already-created copies stay)
export const stopRecurrence = catchAsync(async (req, res, next) => {
  const updated = await Expense.findOneAndUpdate(
    { _id: req.params.id, companyId: req.user.companyId },
    { $set: { isRecurring: false, nextRunAt: null } },
    { new: true },
  );

  if (!updated) return next(new AppError("Expense not found", 404));

  await auditLogger.expenseUpdated(
    updated._id,
    req.user._id,
    { action: "recurrence_stopped" },
    req.user.companyId
  );

  res.json({ success: true, message: "Recurrence stopped", expense: updated });
});

// GET /api/expenses/export?format=csv&from=&to=&status=&category=
// Streams a CSV of the caller's company's expenses (see src/services/expenseExport.js).
export const exportExpenses = catchAsync(async (req, res, next) => {
  const { format, from, to, status, category } = req.validated.query;

  if (format === "pdf") {
    return next(new AppError("PDF export is not available yet; use format=csv", 501));
  }
  if (!req.user.companyId) return next(new AppError("You must be assigned to a company", 400));

  const filter = exportFilter({ companyId: req.user.companyId, from, to, status, category });

  const total = await Expense.countDocuments(filter);
  if (total > MAX_EXPORT_ROWS) {
    return next(new AppError(`Too many expenses to export (${total}); narrow the date range (max ${MAX_EXPORT_ROWS} rows)`, 400));
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="expenses-${stamp}.csv"`);
  res.setHeader("Cache-Control", "no-store");

  const rows = await streamExpensesCsv(res, filter);

  // Counts only — never the exported data
  await auditLogger.expenseUpdated(
    null,
    req.user._id,
    { action: "expenses_exported", format, rows, from, to },
    req.user.companyId
  );
});
