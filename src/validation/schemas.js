// backend/src/validation/schemas.js
// Zod schemas for the API boundary (used with middleware/validate.js).
// z.object() strips unknown keys, so only the fields listed here reach controllers.
// Enum values are read from the Mongoose models so there is one source of truth.
import { z } from "zod";
import Expense from "../models/expense.js";
import Budget from "../models/budget.js";
import { RECURRENCE_INTERVALS } from "../utils/recurrence.js";

const enumOf = (model, path) => model.schema.path(path).enumValues.filter((v) => v !== null);

const EXPENSE_CATEGORIES = enumOf(Expense, "category");
const DEPARTMENTS = enumOf(Expense, "department");
const EXPENSE_STATUSES = enumOf(Expense, "status");
const PAYMENT_METHODS = enumOf(Expense, "paymentMethod");
const BUDGET_CATEGORIES = enumOf(Budget, "category");
const BUDGET_PERIODS = enumOf(Budget, "period");

// ─── Building blocks ──────────────────────────────────────────────────────────

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, "Invalid id");
const email = z.string().trim().toLowerCase().pipe(z.email("Invalid email address"));
const name = z.string().trim().min(1, "Required").max(100);
const optionalText = (max) => z.string().trim().max(max).nullish();
const httpUrl = z.url({ protocol: /^https?$/, error: "Must be an http(s) URL" });
const optionalUrl = z.union([httpUrl, z.literal("")]).nullish();
const positiveAmount = z.coerce.number().positive("Must be a positive number");

// Same rules as authController.validatePassword
const strongPassword = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(200)
  .regex(/[A-Za-z]/, "Password must contain at least one letter")
  .regex(/[0-9]/, "Password must contain at least one number");

// ─── Auth ─────────────────────────────────────────────────────────────────────

export const registerSchema = z.object({
  email,
  password: strongPassword,
  firstName: name,
  lastName: name,
  phone: optionalText(30),
  registerAsAdmin: z.boolean().optional(),
  invitationToken: z.string().min(1).max(200).optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().min(1, "Email is required").max(254),
  password: z.string().min(1, "Password is required").max(200),
});

export const updateProfileSchema = z.object({
  firstName: name.optional(),
  lastName: name.optional(),
  phone: optionalText(30),
  avatar: optionalUrl,
  preferences: z
    .object({
      theme: z.enum(["light", "dark", "auto"]),
      currency: z.string().trim().max(10),
      language: z.string().trim().max(10),
    })
    .partial()
    .optional(),
});

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Current password is required").max(200),
  newPassword: strongPassword,
});

export const forgotPasswordSchema = z.object({ email });

const linkToken = z.string().trim().min(1, "Token is required").max(200);

export const resetPasswordSchema = z.object({
  token: linkToken,
  newPassword: strongPassword,
});

export const verifyEmailSchema = z.object({ token: linkToken });

export const adminResetPasswordParams = z.object({ userId: objectId });
export const adminResetPasswordSchema = z.object({ newPassword: strongPassword });

// ─── Expenses ─────────────────────────────────────────────────────────────────

const expenseFields = {
  amount: positiveAmount,
  category: z.enum(EXPENSE_CATEGORIES),
  department: z.enum(DEPARTMENTS),
  description: z.string().trim().min(1, "Description is required").max(500),
  date: z.coerce.date().optional(),
  vendor: optionalText(200),
  paymentMethod: z.enum(PAYMENT_METHODS).nullish(),
  receiptUrl: optionalUrl,
  notes: optionalText(1000),
};

export const createExpenseSchema = z
  .object({
    ...expenseFields,
    // Recurrence is set up at creation only (see src/services/recurringExpenses.js)
    isRecurring: z.boolean().optional(),
    recurrenceInterval: z.enum(RECURRENCE_INTERVALS).nullish(),
    recurrenceEndDate: z.coerce.date().nullish(),
  })
  .refine((e) => !e.isRecurring || e.recurrenceInterval, {
    message: "recurrenceInterval is required for a recurring expense",
    path: ["recurrenceInterval"],
  })
  .refine((e) => !e.recurrenceEndDate || !e.date || e.recurrenceEndDate > e.date, {
    message: "recurrenceEndDate must be after the expense date",
    path: ["recurrenceEndDate"],
  });

export const updateExpenseSchema = z.object({
  ...z.object(expenseFields).partial().shape,
  // Kept (not stripped) so the controller can refuse it with its explicit 403
  status: z.unknown().optional(),
});

// Required: the reason is stored on the expense and shown to the submitter
export const rejectExpenseSchema = z.object({
  reason: z.string().trim().min(1, "A rejection reason is required").max(1000),
});

export const listExpensesQuery = z.object({
  category: z.enum(EXPENSE_CATEGORIES).optional(),
  department: z.enum(DEPARTMENTS).optional(),
  status: z.enum(EXPENSE_STATUSES).optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
  seriesId: objectId.optional(), // copies generated from one recurring expense
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});

// GET /api/expenses/export — default range: 1st of the current month (UTC) → now
const EXPORT_MAX_RANGE_DAYS = 366;
export const exportExpensesQuery = z
  .object({
    format: z.enum(["csv", "pdf"]).default("csv"),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
    status: z.enum(EXPENSE_STATUSES).optional(),
    category: z.enum(EXPENSE_CATEGORIES).optional(),
  })
  .transform((q) => {
    const now = new Date();
    return {
      ...q,
      from: q.from ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      to: q.to ?? now,
    };
  })
  .refine((q) => q.from <= q.to, { message: "from must be on or before to", path: ["from"] })
  .refine((q) => q.to - q.from <= EXPORT_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000, {
    message: `The export range can't exceed ${EXPORT_MAX_RANGE_DAYS} days`,
    path: ["to"],
  });

// ─── Budgets ──────────────────────────────────────────────────────────────────

const budgetFields = {
  category: z.enum(BUDGET_CATEGORIES),
  amount: positiveAmount,
  period: z.enum(BUDGET_PERIODS).optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().nullish(),
  name: optionalText(100),
  description: optionalText(500),
  warningThreshold: z.coerce.number().min(1).max(100).optional(),
};

const endAfterStart = (b) => !b.startDate || !b.endDate || b.endDate > b.startDate;
const endAfterStartIssue = { message: "endDate must be after startDate", path: ["endDate"] };

export const createBudgetSchema = z.object(budgetFields).refine(endAfterStart, endAfterStartIssue);

export const updateBudgetSchema = z
  .object({ ...z.object(budgetFields).partial().shape, isActive: z.boolean().optional() })
  .refine(endAfterStart, endAfterStartIssue);

// ─── Invitations ──────────────────────────────────────────────────────────────

export const sendInvitationSchema = z.object({
  email,
  message: optionalText(500),
});

// ─── Analytics ────────────────────────────────────────────────────────────────

// Each endpoint keeps its own default when `months` is omitted
export const analyticsQuery = z.object({
  months: z.coerce.number().int().min(1).max(36).optional(),
});

// ─── Companies ────────────────────────────────────────────────────────────────

const companyFields = {
  name: z.string().trim().min(1, "Company name is required").max(200),
  industry: z.string().trim().min(1, "Industry is required").max(100),
  currency: z.string().trim().min(1).max(10).optional(),
  description: optionalText(1000),
  logo: optionalUrl,
  email: z.union([email, z.literal("")]).nullish(),
  phone: optionalText(30),
  website: optionalUrl,
  address: optionalText(300),
};

export const createCompanySchema = z.object(companyFields);

export const updateCompanySchema = z.object({
  ...z.object(companyFields).partial().shape,
  taxId: optionalText(50),
  registrationNumber: optionalText(50),
  fiscalYearStart: z.coerce.number().int().min(1).max(12).optional(),
  // isActive is not editable here: use DELETE /api/companies/:id and POST .../restore
  settings: z
    .object({
      defaultCurrency: z.string().trim().max(10),
      budgetAlerts: z.boolean(),
      expenseApprovalRequired: z.boolean(),
      expenseThreshold: z.coerce.number().min(0),
    })
    .partial()
    .optional(),
});
