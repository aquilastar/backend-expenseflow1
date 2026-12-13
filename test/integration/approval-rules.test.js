/**
 * Tiered approval (rules in src/models/expense.js → assertMayApprove):
 *  - amount <= company.settings.expenseThreshold → any approver
 *  - amount >  threshold                          → admins only (403 otherwise)
 *  - amount >  approver's user.maxApprovalAmount  → not that approver (403)
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import Expense from "../../src/models/expense.js";
import Company from "../../src/models/company.js";
import User from "../../src/models/user.js";
import { authHeader, createCompanyWithAdmin, createMember, createExpense } from "../helpers/factories.js";

const approve = (expense, user) =>
  request(app).post(`/api/expenses/${expense._id}/approve`).set(authHeader(user));
const statusOf = async (expense) => (await Expense.findById(expense._id)).status;

describe("Approval rules", () => {
  let a, submitter, manager;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha"); // expenseThreshold defaults to 1000
    submitter = await createMember(a.company);
    manager = await createMember(a.company);
  });

  const expenseOf = (amount, owner = submitter) => createExpense(a.company, owner, { amount });

  describe("company threshold", () => {
    it("a manager may approve an expense under the threshold", async () => {
      const res = await approve(await expenseOf(250), manager);

      expect(res.status).toBe(200);
      expect(res.body.expense.status).toBe("approved");
    });

    it("exactly at the threshold, a manager may approve", async () => {
      expect((await approve(await expenseOf(1000), manager)).status).toBe(200);
    });

    it("one unit over the threshold needs an admin", async () => {
      const expense = await expenseOf(1000.01);

      const byManager = await approve(expense, manager);
      expect(byManager.status).toBe(403);
      expect(byManager.body.error).toBe("Expenses above 1000 require an admin to approve");
      expect(await statusOf(expense)).toBe("pending");

      expect((await approve(expense, a.admin)).status).toBe(200);
    });

    it("uses the company's configured threshold", async () => {
      await Company.updateOne({ _id: a.company._id }, { "settings.expenseThreshold": 50 });

      expect((await approve(await expenseOf(60), manager)).status).toBe(403);
      expect((await approve(await expenseOf(50), manager)).status).toBe(200);
    });

    it("a null threshold means no tiering (any approver)", async () => {
      await Company.updateOne({ _id: a.company._id }, { "settings.expenseThreshold": null });

      expect((await approve(await expenseOf(1_000_000), manager)).status).toBe(200);
    });

    it("an old company document without the setting gets the default of 1000", async () => {
      await Company.collection.updateOne({ _id: a.company._id }, { $unset: { settings: "" } });

      expect((await approve(await expenseOf(1001), manager)).status).toBe(403);
      expect((await approve(await expenseOf(999), manager)).status).toBe(200);
    });

    it("rejects a negative threshold on company update", async () => {
      const res = await request(app)
        .put(`/api/companies/${a.company._id}`)
        .set(authHeader(a.admin))
        .send({ settings: { expenseThreshold: -1 } });

      expect(res.status).toBe(400);
    });
  });

  describe("approver's personal limit (maxApprovalAmount)", () => {
    it("caps a manager even under the company threshold", async () => {
      await User.updateOne({ _id: manager._id }, { maxApprovalAmount: 500 });

      expect((await approve(await expenseOf(500), manager)).status).toBe(200); // exactly at the limit
      const over = await approve(await expenseOf(500.01), manager);
      expect(over.status).toBe(403);
      expect(over.body.error).toBe("This expense exceeds your approval limit of 500");
    });

    it("caps an admin too: allowed at the limit, blocked one unit over", async () => {
      await User.updateOne({ _id: a.admin._id }, { maxApprovalAmount: 5000 });

      expect((await approve(await expenseOf(5000), a.admin)).status).toBe(200);
      const over = await expenseOf(5000.01);
      expect((await approve(over, a.admin)).status).toBe(403);
      expect(await statusOf(over)).toBe("pending");
    });

    it("an admin without a personal limit can approve any amount", async () => {
      expect((await approve(await expenseOf(9_999_999), a.admin)).status).toBe(200);
    });
  });

  describe("guards that apply regardless of amount", () => {
    it("no self-approval, even for a small expense by an admin", async () => {
      const own = await expenseOf(10, a.admin);

      const res = await approve(own, a.admin);

      expect(res.status).toBe(403);
      expect(res.body.error).toBe("You cannot approve your own expense");
    });

    it("an admin of another company can never approve (API)", async () => {
      const b = await createCompanyWithAdmin("Beta");
      const expense = await expenseOf(2000);

      expect((await approve(expense, b.admin)).status).toBe(403);
      expect(await statusOf(expense)).toBe("pending");
    });

    it("an admin of another company can never approve (model, e.g. scripts)", async () => {
      const b = await createCompanyWithAdmin("Beta");
      const expense = await expenseOf(10);

      await expect(expense.transitionTo("approved", b.admin)).rejects.toMatchObject({ statusCode: 403 });
      expect(await statusOf(expense)).toBe("pending");
    });

    it("the rules don't change the state graph: approving a paid expense is still 409", async () => {
      const expense = await expenseOf(5000);
      await Expense.updateOne({ _id: expense._id }, { status: "paid" });

      expect((await approve(expense, manager)).status).toBe(409);
    });
  });

  describe("concurrency", () => {
    it("two admins racing: exactly one approval wins", async () => {
      const otherAdmin = await createMember(a.company, { globalRole: "admin" });
      const expense = await expenseOf(3000);

      const results = await Promise.all([approve(expense, a.admin), approve(expense, otherAdmin)]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    });

    it("an amount raised after the rule was checked is not approved under the old amount", async () => {
      const expense = await expenseOf(900);
      const loadedByManager = await Expense.findById(expense._id); // sees 900: under the threshold

      await Expense.updateOne({ _id: expense._id }, { amount: 50_000 }); // edited meanwhile

      await expect(loadedByManager.transitionTo("approved", manager)).rejects.toMatchObject({ statusCode: 409 });
      expect(await statusOf(expense)).toBe("pending");
    });
  });
});
