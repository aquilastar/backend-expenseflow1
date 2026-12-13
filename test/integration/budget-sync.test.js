/**
 * Budget spending is computed on read (Budget.attachSpending in src/models/budget.js):
 * every budget response sums the company's APPROVED + PAID expenses in the budget's
 * category and date range. Nothing is stored, so there is nothing to drift.
 *
 * Expenses are submitted by a member and approved by the admin (no self-approval).
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import Budget from "../../src/models/budget.js";
import {
  authHeader,
  createCompanyWithAdmin,
  createMember,
  createBudget,
  createExpense,
  daysAgo,
} from "../helpers/factories.js";

const act = (path, expense, user) =>
  request(app)
    .post(`/api/expenses/${expense._id}/${path}`)
    .set(authHeader(user))
    .send({ reason: "Not a business expense" }); // required for reject, ignored otherwise

describe("Budget spending (computed on read)", () => {
  let a, member, budget;

  const readBudget = async (b = budget, user = a.admin) =>
    (await request(app).get(`/api/budgets/${b._id}`).set(authHeader(user))).body.budget;
  const spendingOf = async (b, user) => (await readBudget(b, user)).currentSpending;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
    budget = await createBudget(a.company, a.admin, { category: "Travel", amount: 1000 });
  });

  describe("totals", () => {
    it("counts an approved expense", async () => {
      const expense = await createExpense(a.company, member, { amount: 100 });

      expect((await act("approve", expense, a.admin)).status).toBe(200);
      expect(await spendingOf(budget)).toBe(100);
    });

    it("counts approved and paid, ignores pending and rejected", async () => {
      const approved = await createExpense(a.company, member, { amount: 100 });
      const paid = await createExpense(a.company, member, { amount: 50 });
      const rejected = await createExpense(a.company, member, { amount: 400 });
      await createExpense(a.company, member, { amount: 999 }); // stays pending

      await act("approve", approved, a.admin);
      await act("approve", paid, a.admin);
      await act("mark-paid", paid, a.admin);
      await act("reject", rejected, a.admin);

      expect(await spendingOf(budget)).toBe(150);
    });

    it("uses the edited amount when a pending expense is changed before approval", async () => {
      const expense = await createExpense(a.company, member, { amount: 100 });
      await request(app).put(`/api/expenses/${expense._id}`).set(authHeader(member)).send({ amount: 300 });

      await act("approve", expense, a.admin);

      expect(await spendingOf(budget)).toBe(300);
    });

    it("drops a deleted approved expense from the total", async () => {
      const keep = await createExpense(a.company, member, { amount: 100 });
      const remove = await createExpense(a.company, member, { amount: 40 });
      await act("approve", keep, a.admin);
      await act("approve", remove, a.admin);

      const res = await request(app).delete(`/api/expenses/${remove._id}`).set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(await spendingOf(budget)).toBe(100);
    });

    it("includes expenses approved before the budget was created", async () => {
      const expense = await createExpense(a.company, member, { amount: 100, category: "Software" });
      await act("approve", expense, a.admin);

      const res = await request(app)
        .post("/api/budgets")
        .set(authHeader(a.admin))
        .send({ category: "Software", amount: 500, startDate: daysAgo(30) });

      expect(res.status).toBe(201);
      expect(res.body.budget.currentSpending).toBe(100);
    });

    it("keeps list, detail and summary consistent", async () => {
      const expense = await createExpense(a.company, member, { amount: 250 });
      await act("approve", expense, a.admin);

      const list = await request(app).get("/api/budgets").set(authHeader(a.admin));
      const summary = await request(app).get("/api/budgets/summary/overview").set(authHeader(a.admin));

      expect(list.body.budgets[0].currentSpending).toBe(250);
      expect(list.body.budgets[0].remaining).toBe(750);
      expect(summary.body.summary.totalSpending).toBe(250);
      expect(await spendingOf(budget)).toBe(250);
    });
  });

  describe("status", () => {
    it("reports warning and exceeded from live spending", async () => {
      const big = await createExpense(a.company, member, { amount: 850 });
      await act("approve", big, a.admin);
      expect((await readBudget()).status).toBe("warning");

      const more = await createExpense(a.company, member, { amount: 200 });
      await act("approve", more, a.admin);
      const b = await readBudget();
      expect(b.status).toBe("exceeded");
      expect(b.percentageUsed).toBe(100);
    });
  });

  describe("idempotency", () => {
    it("reading the budget repeatedly gives the same total", async () => {
      const expense = await createExpense(a.company, member, { amount: 100 });
      await act("approve", expense, a.admin);

      const results = await Promise.all([spendingOf(budget), spendingOf(budget), spendingOf(budget)]);

      expect(results).toEqual([100, 100, 100]);
    });

    it("a repeated approval is refused and does not double-count", async () => {
      const expense = await createExpense(a.company, member, { amount: 100 });

      await act("approve", expense, a.admin);
      const second = await act("approve", expense, a.admin);

      expect(second.status).toBe(409);
      expect(await spendingOf(budget)).toBe(100);
    });

    it("concurrent approvals of the same expense count it once", async () => {
      const expense = await createExpense(a.company, member, { amount: 100 });

      const results = await Promise.all([act("approve", expense, a.admin), act("approve", expense, a.admin)]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await spendingOf(budget)).toBe(100);
    });
  });

  describe("tenant scoping", () => {
    it("only counts the budget's own company's expenses", async () => {
      const b = await createCompanyWithAdmin("Beta");
      const memberB = await createMember(b.company);
      const budgetB = await createBudget(b.company, b.admin, { category: "Travel", amount: 1000 });
      const expenseB = await createExpense(b.company, memberB, { amount: 700 });

      await act("approve", expenseB, b.admin);

      expect(await spendingOf(budgetB, b.admin)).toBe(700);
      expect(await spendingOf(budget)).toBe(0);
    });
  });

  describe("edge cases", () => {
    it("reports zero and on_track for a budget with no expenses", async () => {
      const b = await readBudget();

      expect(b.currentSpending).toBe(0);
      expect(b.remaining).toBe(1000);
      expect(b.status).toBe("on_track");
    });

    it("reports inactive budgets as inactive", async () => {
      await Budget.updateOne({ _id: budget._id }, { isActive: false });

      expect((await readBudget()).status).toBe("inactive");
    });

    it("ignores expenses outside the budget's date range", async () => {
      await createBudget(a.company, a.admin, { category: "Software", startDate: daysAgo(30), endDate: daysAgo(10) });
      const before = await createExpense(a.company, member, { amount: 100, date: daysAgo(60) });
      const after = await createExpense(a.company, member, { amount: 100, category: "Software", date: daysAgo(1) });
      await act("approve", before, a.admin);
      await act("approve", after, a.admin);

      const list = await request(app).get("/api/budgets").set(authHeader(a.admin));

      expect(list.body.budgets.map((x) => x.currentSpending)).toEqual([0, 0]);
    });

    it("approves fine when no budget exists for the category", async () => {
      const expense = await createExpense(a.company, member, { amount: 100, category: "Legal" });

      const res = await act("approve", expense, a.admin);

      expect(res.status).toBe(200);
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

    it("ignores a stale stored currentSpending value", async () => {
      await Budget.updateOne({ _id: budget._id }, { currentSpending: 123456, status: "exceeded" });

      const b = await readBudget();

      expect(b.currentSpending).toBe(0);
      expect(b.status).toBe("on_track");
    });
  });
});
