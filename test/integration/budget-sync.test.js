/**
 * Budget sync: Budget.currentSpending is recomputed by the Expense model's
 * post("save") / post("deleteOne") hooks (src/models/expense.js) from the sum of
 * approved + paid expenses in the budget's category and date range.
 *
 * Tests go through the real endpoints (approve / update / delete) so the hooks
 * run exactly as in production. Known bugs are recorded with `it.failing`.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import Budget from "../../src/models/budget.js";
import {
  authHeader,
  createCompanyWithAdmin,
  createBudget,
  createExpense,
  daysAgo,
} from "../helpers/factories.js";

const approve = (expense, user) =>
  request(app).post(`/api/expenses/${expense._id}/approve`).set(authHeader(user));

const spendingOf = async (budget) => (await Budget.findById(budget._id)).currentSpending;

describe("Budget sync", () => {
  let a, budget;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    budget = await createBudget(a.company, a.admin, { category: "Travel", amount: 1000 });
  });

  describe("derived values", () => {
    it("adds an approved expense to the matching budget", async () => {
      const expense = await createExpense(a.company, a.admin, { amount: 100 });

      const res = await approve(expense, a.admin);

      expect(res.status).toBe(200);
      expect(await spendingOf(budget)).toBe(100);
    });

    it("sums several approved expenses and ignores pending ones", async () => {
      const e1 = await createExpense(a.company, a.admin, { amount: 100 });
      const e2 = await createExpense(a.company, a.admin, { amount: 150 });
      await createExpense(a.company, a.admin, { amount: 999 }); // stays pending

      await approve(e1, a.admin);
      await approve(e2, a.admin);

      expect(await spendingOf(budget)).toBe(250);
    });

    it("recomputes when an approved expense's amount is edited", async () => {
      const expense = await createExpense(a.company, a.admin, { amount: 100 });
      await approve(expense, a.admin);

      const res = await request(app)
        .put(`/api/expenses/${expense._id}`)
        .set(authHeader(a.admin))
        .send({ amount: 300 });

      expect(res.status).toBe(200);
      expect(await spendingOf(budget)).toBe(300);
    });

    it("recomputes when an approved expense is deleted", async () => {
      const keep = await createExpense(a.company, a.admin, { amount: 100 });
      const remove = await createExpense(a.company, a.admin, { amount: 40 });
      await approve(keep, a.admin);
      await approve(remove, a.admin);

      const res = await request(app).delete(`/api/expenses/${remove._id}`).set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(await spendingOf(budget)).toBe(100);
    });
  });

  describe("idempotency", () => {
    it("approving the same expense twice does not double-count", async () => {
      const expense = await createExpense(a.company, a.admin, { amount: 100 });

      await approve(expense, a.admin);
      await approve(expense, a.admin);

      expect(await spendingOf(budget)).toBe(100);
    });

    it("re-saving an approved expense without changes keeps the same total", async () => {
      const expense = await createExpense(a.company, a.admin, { amount: 100 });
      await approve(expense, a.admin);

      expense.status = "approved";
      expense.amount = 100;
      await expense.save();
      await expense.save();

      expect(await spendingOf(budget)).toBe(100);
    });
  });

  describe("tenant scoping", () => {
    it("only touches the budget of the expense's own company", async () => {
      const b = await createCompanyWithAdmin("Beta");
      const budgetB = await createBudget(b.company, b.admin, { category: "Travel", amount: 1000 });
      const expenseB = await createExpense(b.company, b.admin, { amount: 700 });

      await approve(expenseB, b.admin);

      expect(await spendingOf(budgetB)).toBe(700);
      expect(await spendingOf(budget)).toBe(0);
    });
  });

  describe("edge cases", () => {
    it("ignores expenses dated before the budget starts", async () => {
      const old = await createExpense(a.company, a.admin, { amount: 100, date: daysAgo(60) });

      await approve(old, a.admin);

      expect(await spendingOf(budget)).toBe(0);
    });

    it("approves fine when no budget exists for the category", async () => {
      const expense = await createExpense(a.company, a.admin, { amount: 100, category: "Software" });

      const res = await approve(expense, a.admin);

      expect(res.status).toBe(200);
      expect(res.body.expense.status).toBe("approved");
      expect(await spendingOf(budget)).toBe(0);
    });

    it("rejects creating a zero-amount budget", async () => {
      const res = await request(app)
        .post("/api/budgets")
        .set(authHeader(a.admin))
        .send({ category: "Software", amount: 0 });

      expect(res.status).toBe(400);
      expect(await Budget.countDocuments({ category: "Software" })).toBe(0);
    });
  });

  describe("known bugs (expected to fail until fixed)", () => {
    // Bug: post-save hook returns early unless the NEW status is approved/paid.
    it.failing("reduces spending when an approved expense is rejected", async () => {
      const expense = await createExpense(a.company, a.admin, { amount: 100 });
      await approve(expense, a.admin);

      await request(app).post(`/api/expenses/${expense._id}/reject`).set(authHeader(a.admin));

      expect(await spendingOf(budget)).toBe(0);
    });

    // Bug: createBudget always starts currentSpending at 0.
    it.failing("counts already-approved expenses when a budget is created", async () => {
      const expense = await createExpense(a.company, a.admin, { amount: 100, category: "Software" });
      await approve(expense, a.admin);

      const res = await request(app)
        .post("/api/budgets")
        .set(authHeader(a.admin))
        .send({ category: "Software", amount: 500, startDate: daysAgo(30) });

      expect(res.body.budget.currentSpending).toBe(100);
    });

    // Bug: sync uses updateOne, so the pre-save hook that sets `status` never runs.
    it.failing("updates budget status when spending exceeds the amount", async () => {
      const expense = await createExpense(a.company, a.admin, { amount: 1500 });
      await approve(expense, a.admin);

      expect((await Budget.findById(budget._id)).status).toBe("exceeded");
    });
  });
});
