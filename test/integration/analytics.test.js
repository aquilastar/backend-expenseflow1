/**
 * Analytics endpoints now run as aggregations (src/services/analytics.js).
 * Each response is compared with the previous in-memory algorithm applied to the
 * same seeded data, and must stay tenant-scoped.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import mongoose from "mongoose";
import app from "../../src/app.js";
import Expense from "../../src/models/expense.js";
import {
  authHeader,
  createCompanyWithAdmin,
  createMember,
  createBudget,
  createExpense,
  daysAgo,
} from "../helpers/factories.js";

const round2 = (n) => Math.round(n * 100) / 100;
const get = (url, user) => request(app).get(url).set(authHeader(user));

describe("Analytics (aggregation pipelines)", () => {
  let a, alice, bob, b;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    alice = await createMember(a.company, { firstName: "Alice", lastName: "A" });
    bob = await createMember(a.company, { firstName: "Bob", lastName: "B" });
    b = await createCompanyWithAdmin("Beta");
    const eve = await createMember(b.company, { firstName: "Eve", lastName: "E" });

    // Company A: mix of users, categories, statuses and months
    const rows = [
      [alice, 100.1, "Travel", 2, "approved"],
      [alice, 50.25, "Software", 5, "pending"],
      [bob, 300, "Travel", 40, "paid"],
      [bob, 20, "Meals & Entertainment", 45, "rejected"],
      [alice, 75.5, "Software", 70, "approved"],
      [bob, 999, "Hardware", 400, "approved"], // outside every default range
    ];
    for (const [user, amount, category, days, status] of rows) {
      await createExpense(a.company, user, { amount, category, date: daysAgo(days), status });
    }
    // Company B: must never show up in A's numbers
    await createExpense(b.company, eve, { amount: 5000, category: "Travel", date: daysAgo(3) });
    await createBudget(a.company, a.admin, { category: "Travel", amount: 1000, startDate: daysAgo(30) });
  });

  // Reference implementation: the previous in-memory algorithm
  const reference = async (months, companyId = a.company._id) => {
    const start = new Date();
    start.setMonth(start.getMonth() - months);
    // trusted(): the app runs with sanitizeFilter, which rejects raw operator objects
    const docs = await Expense.find({ companyId, date: mongoose.trusted({ $gte: start, $lte: new Date() }) }).lean();
    const byCat = {};
    for (const e of docs) {
      byCat[e.category] ??= { amount: 0, count: 0 };
      byCat[e.category].amount += e.amount;
      byCat[e.category].count += 1;
    }
    return { docs, byCat, total: docs.reduce((s, e) => s + e.amount, 0) };
  };

  it("overview matches the in-memory totals", async () => {
    const ref = await reference(3);
    const res = await get("/api/analytics/overview", a.admin);

    expect(res.status).toBe(200);
    expect(res.body.data.totalSpent).toBe(round2(ref.total));
    expect(res.body.data.totalExpenses).toBe(ref.docs.length);
    expect(res.body.data.monthlyAverage).toBe(round2(ref.total / 3));
    expect(res.body.data.topCategory).toBe("Travel");
    expect(res.body.data.topCategoryAmount).toBe(round2(ref.byCat.Travel.amount));
    expect(res.body.data.totalBudget).toBe(1000);
  });

  it("category breakdown matches, sorted by amount", async () => {
    const ref = await reference(3);
    const res = await get("/api/analytics/categories", a.admin);

    const expected = Object.entries(ref.byCat)
      .map(([category, d]) => ({
        category,
        amount: round2(d.amount),
        count: d.count,
        percentage: Math.round((d.amount / ref.total) * 10000) / 100,
        average: round2(d.amount / d.count),
      }))
      .sort((x, y) => y.amount - x.amount);
    expect(res.body.data).toEqual(expected);
    expect(res.body.totalSpent).toBe(round2(ref.total));
  });

  it("trends groups by month in order", async () => {
    const ref = await reference(6);
    const res = await get("/api/analytics/trends", a.admin);

    const byMonth = {};
    for (const e of ref.docs) {
      const d = new Date(e.date);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      byMonth[key] ??= { month: d.toLocaleDateString("en-US", { month: "short", year: "numeric" }), amount: 0, count: 0, monthKey: key };
      byMonth[key].amount += e.amount;
      byMonth[key].count += 1;
    }
    const expected = Object.values(byMonth)
      .sort((x, y) => x.monthKey.localeCompare(y.monthKey))
      .map((m) => ({ ...m, amount: round2(m.amount) }));

    expect(res.body.data).toEqual(expected);
    expect(res.body.months).toBe(6);
  });

  it("user performance matches per-user totals and top categories", async () => {
    const res = await get("/api/analytics/user-performance", a.admin);

    expect(res.body.data.map((u) => u.user.name)).toEqual(["Bob B", "Alice A"]);
    const [bobRow, aliceRow] = res.body.data;
    expect(bobRow).toMatchObject({ totalSpent: 320, expenseCount: 2, averageExpense: 160 });
    expect(aliceRow.totalSpent).toBe(round2(100.1 + 50.25 + 75.5));
    expect(aliceRow.topCategories).toEqual([
      { category: "Software", amount: 125.75 },
      { category: "Travel", amount: 100.1 },
    ]);
    expect(aliceRow.categories).toEqual({ Travel: 100.1, Software: 125.75 });
    expect(aliceRow.user).toMatchObject({ email: alice.email, name: "Alice A" });
  });

  it("budget vs actual uses the category totals and live budget status", async () => {
    const res = await get("/api/analytics/budget-vs-actual", a.admin);

    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      category: "Travel",
      budgetAmount: 1000,
      actualSpending: 100.1, // last month, all statuses
      isOverBudget: false,
      status: "on_track",
    });
  });

  it("never includes another company's expenses", async () => {
    const [overviewA, overviewB] = await Promise.all([
      get("/api/analytics/overview", a.admin),
      get("/api/analytics/overview", b.admin),
    ]);

    expect(overviewA.body.data.totalSpent).toBe(round2((await reference(3)).total));
    expect(overviewB.body.data.totalSpent).toBe(5000);
    expect(JSON.stringify((await get("/api/analytics/user-performance", a.admin)).body)).not.toContain("Eve");
  });

  it("honours a validated months parameter", async () => {
    const res = await get("/api/analytics/overview?months=24", a.admin);

    expect(res.body.data.totalExpenses).toBe(6);
  });
});
