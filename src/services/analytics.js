// backend/src/services/analytics.js
//
// Aggregation pipelines behind /api/analytics. Each one:
//   - starts with $match on { companyId, date range } — tenant-scoped and served
//     by the { companyId: 1, date: -1 } index;
//   - $projects only the fields later stages need before grouping;
//   - returns small grouped results instead of every expense document.
// Like the previous in-memory version, these count expenses of every status.
import mongoose from "mongoose";
import Expense from "../models/expense.js";
import User from "../models/user.js";

// Month buckets follow the server's time zone, as the previous JS code did
const SERVER_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

const matchCompanyRange = (companyId, startDate, endDate) => ({
  $match: {
    companyId: new mongoose.Types.ObjectId(String(companyId)),
    date: { $gte: startDate, $lte: endDate },
  },
});

/** [{ _id: category, amount, count }] sorted by amount desc, then name. */
export const categoryTotalsPipeline = (companyId, startDate, endDate) => [
  matchCompanyRange(companyId, startDate, endDate),
  { $project: { _id: 0, category: 1, amount: 1 } },
  { $group: { _id: "$category", amount: { $sum: "$amount" }, count: { $sum: 1 } } },
  { $sort: { amount: -1, _id: 1 } },
];

/** [{ _id: "YYYY-MM", amount, count }] sorted by month. */
export const monthlyTotalsPipeline = (companyId, startDate, endDate) => [
  matchCompanyRange(companyId, startDate, endDate),
  {
    $project: {
      _id: 0,
      amount: 1,
      monthKey: { $dateToString: { format: "%Y-%m", date: "$date", timezone: SERVER_TZ } },
    },
  },
  { $group: { _id: "$monthKey", amount: { $sum: "$amount" }, count: { $sum: 1 } } },
  { $sort: { _id: 1 } },
];

/**
 * [{ _id: userId, totalSpent, expenseCount, categories: [{category, amount}], user }]
 * Grouped first, so the users $lookup runs once per user (on the indexed _id),
 * not once per expense.
 */
export const userTotalsPipeline = (companyId, startDate, endDate) => [
  matchCompanyRange(companyId, startDate, endDate),
  { $project: { _id: 0, userId: 1, category: 1, amount: 1 } },
  {
    $group: {
      _id: { userId: "$userId", category: "$category" },
      amount: { $sum: "$amount" },
      count: { $sum: 1 },
    },
  },
  {
    $group: {
      _id: "$_id.userId",
      totalSpent: { $sum: "$amount" },
      expenseCount: { $sum: "$count" },
      categories: { $push: { category: "$_id.category", amount: "$amount" } },
    },
  },
  {
    $lookup: {
      from: User.collection.name,
      localField: "_id",
      foreignField: "_id",
      pipeline: [{ $project: { firstName: 1, lastName: 1, email: 1, avatar: 1 } }],
      as: "user",
    },
  },
  // Expenses whose user no longer exists are dropped, as populate() did before
  { $unwind: "$user" },
  { $sort: { totalSpent: -1 } },
];

export const categoryTotals = (companyId, startDate, endDate) =>
  Expense.aggregate(categoryTotalsPipeline(companyId, startDate, endDate));

export const monthlyTotals = (companyId, startDate, endDate) =>
  Expense.aggregate(monthlyTotalsPipeline(companyId, startDate, endDate));

export const userTotals = (companyId, startDate, endDate) =>
  Expense.aggregate(userTotalsPipeline(companyId, startDate, endDate));
