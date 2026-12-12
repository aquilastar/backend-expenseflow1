/**
 * POST /api/expenses/:id/pay — approved → paid via expense.transitionTo("paid").
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import Expense from "../../src/models/expense.js";
import {
  authHeader,
  createCompanyWithAdmin,
  createMember,
  createBudget,
  createExpense,
} from "../helpers/factories.js";

const pay = (expense, user, path = "pay") =>
  request(app).post(`/api/expenses/${expense._id}/${path}`).set(authHeader(user));

describe("POST /api/expenses/:id/pay", () => {
  let a, member, expense;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
    expense = await createExpense(a.company, member, { amount: 250, status: "approved" });
  });

  it("marks an approved expense as paid and records who and when", async () => {
    const before = Date.now();

    const res = await pay(expense, a.admin);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, message: "Expense marked as paid" });
    expect(res.body.expense.status).toBe("paid");
    const stored = await Expense.findById(expense._id);
    expect(stored.status).toBe("paid");
    expect(stored.paidBy.toString()).toBe(a.admin._id.toString());
    expect(stored.paidAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("is also reachable at the original /mark-paid path", async () => {
    const res = await pay(expense, a.admin, "mark-paid");

    expect(res.status).toBe(200);
    expect(res.body.expense.status).toBe("paid");
  });

  it.each(["pending", "rejected", "paid"])("refuses a %s expense with 409", async (status) => {
    await Expense.updateOne({ _id: expense._id }, { status });

    const res = await pay(expense, a.admin);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(`Cannot change expense status from ${status} to paid`);
    expect((await Expense.findById(expense._id)).status).toBe(status);
  });

  it("returns 404 for another company's expense, without leaking it", async () => {
    const b = await createCompanyWithAdmin("Beta");

    const res = await pay(expense, b.admin);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Expense not found");
    expect(res.body.expense).toBeUndefined();
    expect((await Expense.findById(expense._id)).status).toBe("approved");
  });

  it("refuses managers (admin-only permission) with 403", async () => {
    const colleague = await createMember(a.company);

    const res = await pay(expense, colleague);

    expect(res.status).toBe(403);
    expect((await Expense.findById(expense._id)).status).toBe("approved");
  });

  it("refuses an admin paying their own expense with 403", async () => {
    const own = await createExpense(a.company, a.admin, { status: "approved" });

    const res = await pay(own, a.admin);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("You cannot mark your own expense as paid");
    expect((await Expense.findById(own._id)).status).toBe("approved");
  });

  it("requires authentication", async () => {
    const res = await request(app).post(`/api/expenses/${expense._id}/pay`);

    expect(res.status).toBe(401);
  });

  it("answers an invalid id with 400", async () => {
    const res = await request(app).post("/api/expenses/not-an-id/pay").set(authHeader(a.admin));

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid _id: not-an-id");
  });

  it("two simultaneous pay calls: exactly one succeeds, the other gets 409", async () => {
    const results = await Promise.all([pay(expense, a.admin), pay(expense, a.admin)]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await Expense.findById(expense._id)).status).toBe("paid");
  });

  it("leaves budget spending unchanged (paid counts once, like approved)", async () => {
    const budget = await createBudget(a.company, a.admin, { category: "Travel", amount: 1000 });
    const spending = async () =>
      (await request(app).get(`/api/budgets/${budget._id}`).set(authHeader(a.admin))).body.budget.currentSpending;

    expect(await spending()).toBe(250);
    await pay(expense, a.admin);
    expect(await spending()).toBe(250);
  });
});
