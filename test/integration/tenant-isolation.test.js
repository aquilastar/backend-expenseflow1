/**
 * Tenant isolation: a user of Company A must never read, change or delete
 * Company B's data. Existing API convention for by-id routes is 403 after the
 * lookup; audit entity logs are scoped in the query itself (empty result).
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import Budget from "../../src/models/budget.js";
import Expense from "../../src/models/expense.js";
import AuditLog from "../../src/models/auditLog.js";
import {
  authHeader,
  createCompanyWithAdmin,
  createBudget,
  createExpense,
} from "../helpers/factories.js";

describe("Tenant isolation", () => {
  let a, b, budgetA, budgetB, expenseA, expenseB;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    b = await createCompanyWithAdmin("Beta");
    budgetA = await createBudget(a.company, a.admin, { amount: 1000 });
    budgetB = await createBudget(b.company, b.admin, { amount: 5000 });
    expenseA = await createExpense(a.company, a.admin, { description: "Alpha expense" });
    expenseB = await createExpense(b.company, b.admin, { description: "Beta expense" });
  });

  describe("Budgets", () => {
    it("lets Company A read its own budget", async () => {
      const res = await request(app).get(`/api/budgets/${budgetA._id}`).set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.budget._id).toBe(budgetA._id.toString());
    });

    it("blocks Company A from reading Company B's budget", async () => {
      const res = await request(app).get(`/api/budgets/${budgetB._id}`).set(authHeader(a.admin));

      expect(res.status).toBe(403);
      expect(res.body.budget).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain("5000");
    });

    it("blocks Company A from updating Company B's budget", async () => {
      const res = await request(app)
        .put(`/api/budgets/${budgetB._id}`)
        .set(authHeader(a.admin))
        .send({ amount: 1 });

      expect(res.status).toBe(403);
      const unchanged = await Budget.findById(budgetB._id);
      expect(unchanged.amount).toBe(5000);
    });

    it("blocks Company A from deleting Company B's budget", async () => {
      const res = await request(app).delete(`/api/budgets/${budgetB._id}`).set(authHeader(a.admin));

      expect(res.status).toBe(403);
      expect(await Budget.exists({ _id: budgetB._id })).not.toBeNull();
    });

    it("lists only the caller's own budgets", async () => {
      const res = await request(app).get("/api/budgets").set(authHeader(a.admin));

      expect(res.status).toBe(200);
      const ids = res.body.budgets.map((x) => x._id);
      expect(ids).toEqual([budgetA._id.toString()]);
    });
  });

  describe("Expenses", () => {
    it("lets Company A read its own expense", async () => {
      const res = await request(app).get(`/api/expenses/${expenseA._id}`).set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.expense.description).toBe("Alpha expense");
    });

    it("blocks reading, updating and deleting Company B's expense", async () => {
      const read = await request(app).get(`/api/expenses/${expenseB._id}`).set(authHeader(a.admin));
      const update = await request(app)
        .put(`/api/expenses/${expenseB._id}`)
        .set(authHeader(a.admin))
        .send({ description: "hijacked" });
      const del = await request(app).delete(`/api/expenses/${expenseB._id}`).set(authHeader(a.admin));

      // Detail reads are scoped to the caller's company (404); update/delete still answer 403
      expect([read.status, update.status, del.status]).toEqual([404, 403, 403]);
      expect(read.body.expense).toBeUndefined();

      const stored = await Expense.findById(expenseB._id);
      expect(stored).not.toBeNull();
      expect(stored.description).toBe("Beta expense");
    });

    it("blocks approving Company B's expense", async () => {
      const res = await request(app)
        .post(`/api/expenses/${expenseB._id}/approve`)
        .set(authHeader(a.admin));

      expect(res.status).toBe(403);
      expect((await Expense.findById(expenseB._id)).status).toBe("pending");
    });

    it("lists only the caller's own expenses", async () => {
      const res = await request(app).get("/api/expenses").set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.expenses.map((e) => e.description)).toEqual(["Alpha expense"]);
    });
  });

  describe("Companies", () => {
    it("blocks Company A from reading Company B's company record and users", async () => {
      const company = await request(app).get(`/api/companies/${b.company._id}`).set(authHeader(a.admin));
      const users = await request(app).get(`/api/companies/${b.company._id}/users`).set(authHeader(a.admin));

      expect(company.status).toBe(403);
      expect(users.status).toBe(403);
      expect(users.body.users).toBeUndefined();
    });
  });

  describe("Audit entity logs (scoped in the query)", () => {
    beforeEach(async () => {
      await AuditLog.create([
        { action: "UPDATE", entity: "Budget", entityId: budgetA._id, userId: a.admin._id, companyId: a.company._id },
        { action: "UPDATE", entity: "Budget", entityId: budgetB._id, userId: b.admin._id, companyId: b.company._id },
      ]);
    });

    it("returns Company A's own entity logs", async () => {
      const res = await request(app)
        .get(`/api/audit-logs/entity/Budget/${budgetA._id}`)
        .set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.count).toBe(1);
      expect(res.body.logs[0].companyId).toBe(a.company._id.toString());
    });

    it("returns nothing for Company B's entity, even with a valid id", async () => {
      const res = await request(app)
        .get(`/api/audit-logs/entity/Budget/${budgetB._id}`)
        .set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.logs).toEqual([]);
      expect(res.body.count).toBe(0);
    });
  });
});
