// backend/src/controllers/analyticsController.js
import Budget from "../models/budget.js";
import catchAsync from "../utils/catchAsync.js";
import { categoryTotals, monthlyTotals, userTotals } from "../services/analytics.js";

const round2 = (n) => Math.round(n * 100) / 100;

// `months` is validated by analyticsQuery (integer 1–36); each endpoint has its own default
const dateRange = (req, defaultMonths) => {
  const months = req.validated?.query?.months ?? defaultMonths;
  const endDate = new Date();
  const startDate = new Date();
  startDate.setMonth(startDate.getMonth() - months);
  return { months, startDate, endDate };
};

// GET /api/analytics/overview
export const getOverview = catchAsync(async (req, res) => {
  if (!req.user.companyId) {
    return res.json({ success: true, data: { totalSpent: 0, totalExpenses: 0, monthlyAverage: 0, totalBudget: 0 } });
  }

  const { months, startDate, endDate } = dateRange(req, 3);

  const [categories, budgets] = await Promise.all([
    categoryTotals(req.user.companyId, startDate, endDate),
    Budget.findByCompany(req.user.companyId, true),
  ]);

  const totalSpent = categories.reduce((sum, c) => sum + c.amount, 0);
  const totalExpenses = categories.reduce((sum, c) => sum + c.count, 0);
  const top = categories[0] || { _id: "", amount: 0 }; // sorted by amount desc
  const totalBudget = budgets.reduce((sum, b) => sum + b.amount, 0);

  res.json({
    success: true,
    data: {
      totalSpent: round2(totalSpent),
      totalExpenses,
      monthlyAverage: round2(totalSpent / months),
      topCategory: top._id || "N/A",
      topCategoryAmount: round2(top.amount),
      totalBudget: round2(totalBudget),
      budgetUtilization: totalBudget > 0 ? Math.round((totalSpent / totalBudget) * 10000) / 100 : 0,
      dateRange: {
        start: startDate.toISOString().split("T")[0],
        end: endDate.toISOString().split("T")[0],
      },
    },
  });
});

// GET /api/analytics/categories
export const getCategoryBreakdown = catchAsync(async (req, res) => {
  if (!req.user.companyId) {
    return res.json({ success: true, data: [], totalSpent: 0 });
  }

  const { startDate, endDate } = dateRange(req, 3);
  const categories = await categoryTotals(req.user.companyId, startDate, endDate);

  const totalSpent = categories.reduce((sum, c) => sum + c.amount, 0);

  const result = categories.map((c) => ({
    category: c._id,
    amount: round2(c.amount),
    count: c.count,
    percentage: totalSpent > 0 ? Math.round((c.amount / totalSpent) * 10000) / 100 : 0,
    average: round2(c.amount / c.count),
  }));

  res.json({ success: true, data: result, totalSpent: round2(totalSpent) });
});

// GET /api/analytics/trends
export const getTrends = catchAsync(async (req, res) => {
  if (!req.user.companyId) {
    return res.json({ success: true, data: [] });
  }

  const { months, startDate, endDate } = dateRange(req, 6);
  const monthly = await monthlyTotals(req.user.companyId, startDate, endDate);

  const result = monthly.map((m) => {
    const [year, month] = m._id.split("-").map(Number);
    const monthName = new Date(Date.UTC(year, month - 1, 15)).toLocaleDateString("en-US", {
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    return { month: monthName, amount: round2(m.amount), count: m.count, monthKey: m._id };
  });

  res.json({ success: true, data: result, months });
});

// GET /api/analytics/budget-vs-actual
export const getBudgetVsActual = catchAsync(async (req, res) => {
  if (!req.user.companyId) {
    return res.json({ success: true, data: [] });
  }

  const { startDate, endDate } = dateRange(req, 1);

  const [budgets, categories] = await Promise.all([
    Budget.findByCompany(req.user.companyId, true),
    categoryTotals(req.user.companyId, startDate, endDate),
  ]);
  await Budget.attachSpending(budgets); // fresh `status` per budget

  const categorySpending = Object.fromEntries(categories.map((c) => [c._id, c.amount]));

  const comparison = budgets.map((budget) => {
    const actualSpending = categorySpending[budget.category] || 0;
    const variance = budget.amount - actualSpending;
    const percentageUsed = budget.amount > 0 ? (actualSpending / budget.amount) * 100 : 0;

    return {
      category: budget.category,
      budgetName: budget.name,
      budgetAmount: round2(budget.amount),
      actualSpending: round2(actualSpending),
      variance: round2(variance),
      percentageUsed: round2(percentageUsed),
      status: budget.status,
      isOverBudget: actualSpending > budget.amount,
    };
  });

  res.json({ success: true, data: comparison });
});

// GET /api/analytics/user-performance
export const getUserPerformance = catchAsync(async (req, res) => {
  if (!req.user.companyId) {
    return res.json({ success: true, data: [] });
  }

  const { startDate, endDate } = dateRange(req, 3);
  const users = await userTotals(req.user.companyId, startDate, endDate);

  const result = users.map((u) => {
    const byAmount = [...u.categories].sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category));
    return {
      user: {
        id: u.user._id,
        name: `${u.user.firstName} ${u.user.lastName}`,
        email: u.user.email,
        avatar: u.user.avatar,
      },
      totalSpent: round2(u.totalSpent),
      expenseCount: u.expenseCount,
      categories: Object.fromEntries(u.categories.map((c) => [c.category, c.amount])),
      averageExpense: u.expenseCount > 0 ? round2(u.totalSpent / u.expenseCount) : 0,
      topCategories: byAmount.slice(0, 3).map((c) => ({ category: c.category, amount: round2(c.amount) })),
    };
  });

  res.json({ success: true, data: result });
});

// GET /api/analytics/meta
export const getAnalyticsMeta = catchAsync(async (req, res) => {
  const validCategories = Budget.schema.path("category").enumValues;

  res.json({
    success: true,
    categories: validCategories,
    total: validCategories.length,
    lastUpdated: new Date(),
    note: "Categories are sourced from Budget schema enum (single source of truth)",
  });
});
