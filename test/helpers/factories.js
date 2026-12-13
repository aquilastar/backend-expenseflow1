/**
 * Minimal fixture factories for integration tests.
 * Writes directly through the models (fast, no HTTP) and signs JWTs the same
 * way authController does, so requests go through the real `protect` middleware.
 */
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import User from "../../src/models/user.js";
import Company from "../../src/models/company.js";
import Budget from "../../src/models/budget.js";
import Expense from "../../src/models/expense.js";

export const TEST_PASSWORD = "Password123";

let counter = 0;
const unique = () => `${Date.now()}-${++counter}`;

export const tokenFor = (user) =>
  jwt.sign({ userId: user._id, tv: user.tokenVersion || 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

export const authHeader = (user) => ({ Authorization: `Bearer ${tokenFor(user)}` });

export const createUser = async (overrides = {}) =>
  User.create({
    email: `user-${unique()}@example.com`,
    password: await bcrypt.hash(TEST_PASSWORD, 4),
    firstName: "Test",
    lastName: "User",
    globalRole: "manager",
    ...overrides,
  });

/** Creates an admin and the company they own, linked both ways. */
export const createCompanyWithAdmin = async (name = "Company") => {
  const admin = await createUser({ globalRole: "admin", firstName: `${name}Admin` });
  const company = await Company.create({ name, industry: "Technology", adminId: admin._id });
  admin.companyId = company._id;
  admin.joinedCompanyAt = new Date();
  await admin.save();
  return { admin, company };
};

/** A manager who belongs to `company` (submits expenses the admin can approve). */
export const createMember = (company, overrides = {}) =>
  createUser({
    globalRole: "manager",
    companyId: company._id,
    joinedCompanyAt: new Date(),
    ...overrides,
  });

export const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

export const createBudget = (company, user, overrides = {}) =>
  Budget.create({
    companyId: company._id,
    createdBy: user._id,
    category: "Travel",
    amount: 1000,
    startDate: daysAgo(30),
    ...overrides,
  });

export const createExpense = (company, user, overrides = {}) =>
  Expense.create({
    amount: 100,
    category: "Travel",
    department: "Operations",
    description: "Test expense",
    // A minute ago: inside the current month, so monthly budget periods count it
    date: new Date(Date.now() - 60 * 1000),
    companyId: company._id,
    userId: user._id,
    createdBy: `${user.firstName} ${user.lastName}`,
    ...overrides,
  });
