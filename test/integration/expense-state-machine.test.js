/**
 * Expense status state machine (src/models/expense.js → EXPENSE_TRANSITIONS):
 *   pending → approved | rejected,  approved → paid,  rejected / paid are final.
 * Plus: no self-approval/rejection/payment, locked non-pending expenses,
 * admin-only mark-paid, tenant isolation and concurrent transitions.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import Expense, { EXPENSE_TRANSITIONS } from "../../src/models/expense.js";
import {
  authHeader,
  createCompanyWithAdmin,
  createMember,
  createExpense,
} from "../helpers/factories.js";

// Default body carries the (now required) rejection reason; other actions ignore it
const act = (path, expense, user, body = { reason: "Not a business expense" }) =>
  request(app).post(`/api/expenses/${expense._id}/${path}`).set(authHeader(user)).send(body);

const statusOf = async (expense) => (await Expense.findById(expense._id)).status;

describe("Expense state machine", () => {
  let a, member, expense;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
    expense = await createExpense(a.company, member, { amount: 100 });
  });

  it("exposes the documented transition map", () => {
    expect(EXPENSE_TRANSITIONS).toEqual({
      pending: ["approved", "rejected"],
      approved: ["paid"],
      rejected: [],
      paid: [],
    });
  });

  describe("valid transitions", () => {
    it("pending → approved records who approved and when", async () => {
      const res = await act("approve", expense, a.admin);

      expect(res.status).toBe(200);
      expect(res.body.expense.status).toBe("approved");
      expect(res.body.expense.approvedAt).toBeDefined();
      const stored = await Expense.findById(expense._id);
      expect(stored.approvedBy.toString()).toBe(a.admin._id.toString());
    });

    it("pending → rejected", async () => {
      const res = await act("reject", expense, a.admin, { reason: "No receipt" });

      expect(res.status).toBe(200);
      expect(await statusOf(expense)).toBe("rejected");
    });

    it("approved → paid records paidBy and paidAt", async () => {
      await act("approve", expense, a.admin);

      const res = await act("mark-paid", expense, a.admin);

      expect(res.status).toBe(200);
      expect(res.body.message).toBe("Expense marked as paid");
      const stored = await Expense.findById(expense._id);
      expect(stored.status).toBe("paid");
      expect(stored.paidBy.toString()).toBe(a.admin._id.toString());
      expect(stored.paidAt).toBeInstanceOf(Date);
    });

    it("a manager can approve a colleague's expense", async () => {
      const colleague = await createMember(a.company);

      const res = await act("approve", expense, colleague);

      expect(res.status).toBe(200);
    });
  });

  describe("invalid transitions → 409", () => {
    it.each([
      ["pending", "mark-paid"],
      ["approved", "approve"],
      ["approved", "reject"],
      ["rejected", "approve"],
      ["rejected", "mark-paid"],
      ["paid", "approve"],
      ["paid", "reject"],
      ["paid", "mark-paid"],
    ])("from %s, %s is refused", async (from, path) => {
      await Expense.updateOne({ _id: expense._id }, { status: from });

      const res = await act(path, expense, a.admin);

      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/^Cannot change expense status from/);
      expect(await statusOf(expense)).toBe(from);
    });
  });

  describe("no self-action → 403", () => {
    it.each([
      ["approve", "pending", "You cannot approve your own expense"],
      ["reject", "pending", "You cannot reject your own expense"],
      ["mark-paid", "approved", "You cannot mark your own expense as paid"],
    ])("the submitter cannot %s their own expense", async (path, from, message) => {
      const own = await createExpense(a.company, a.admin, { status: from });

      const res = await act(path, own, a.admin);

      expect(res.status).toBe(403);
      expect(res.body.error).toBe(message);
      expect(await statusOf(own)).toBe(from);
    });

    it("a manager cannot approve their own expense", async () => {
      const res = await act("approve", expense, member);

      expect(res.status).toBe(403);
      expect(await statusOf(expense)).toBe("pending");
    });
  });

  describe("mark-paid authorization", () => {
    it("is admin-only", async () => {
      await act("approve", expense, a.admin);
      const colleague = await createMember(a.company);

      const res = await act("mark-paid", expense, colleague);

      expect(res.status).toBe(403);
      expect(await statusOf(expense)).toBe("approved");
    });
  });

  describe("locked expenses", () => {
    it("pending expenses can still be edited", async () => {
      const res = await request(app)
        .put(`/api/expenses/${expense._id}`)
        .set(authHeader(member))
        .send({ amount: 250, description: "Updated" });

      expect(res.status).toBe(200);
      expect(res.body.expense.amount).toBe(250);
    });

    it.each([
      ["approved", "Approved expenses cannot be modified"],
      ["paid", "Paid expenses cannot be modified"],
      ["rejected", "Rejected expenses cannot be modified"],
    ])("%s expenses refuse edits with 409", async (status, message) => {
      await Expense.updateOne({ _id: expense._id }, { status });

      const res = await request(app)
        .put(`/api/expenses/${expense._id}`)
        .set(authHeader(a.admin))
        .send({ amount: 1, category: "Software", date: "2020-01-01" });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe(message);
      const stored = await Expense.findById(expense._id);
      expect(stored.amount).toBe(100);
      expect(stored.category).toBe("Travel");
    });

    it("refuses status changes through the edit endpoint", async () => {
      const res = await request(app)
        .put(`/api/expenses/${expense._id}`)
        .set(authHeader(a.admin))
        .send({ status: "paid" });

      expect(res.status).toBe(403);
      expect(await statusOf(expense)).toBe("pending");
    });
  });

  describe("tenant isolation", () => {
    it("Company B's admin cannot approve, reject or pay Company A's expense", async () => {
      const b = await createCompanyWithAdmin("Beta");

      const results = await Promise.all([
        act("approve", expense, b.admin),
        act("reject", expense, b.admin),
        act("mark-paid", expense, b.admin),
      ]);

      // approve answers 403; reject and pay look up within the caller's company → 404
      expect(results.map((r) => r.status)).toEqual([403, 404, 404]);
      expect(await statusOf(expense)).toBe("pending");
    });
  });

  describe("concurrency", () => {
    it("approve and reject racing: exactly one wins", async () => {
      const results = await Promise.all([act("approve", expense, a.admin), act("reject", expense, a.admin)]);

      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 409]);
      const winner = results.find((r) => r.status === 200).body.expense.status;
      expect(await statusOf(expense)).toBe(winner);
    });

    it("transitionTo refuses to act on a stale document", async () => {
      const copy1 = await Expense.findById(expense._id);
      const copy2 = await Expense.findById(expense._id);

      await copy1.transitionTo("approved", a.admin);

      await expect(copy2.transitionTo("rejected", a.admin)).rejects.toMatchObject({ statusCode: 409 });
      expect(await statusOf(expense)).toBe("approved");
    });
  });
});
