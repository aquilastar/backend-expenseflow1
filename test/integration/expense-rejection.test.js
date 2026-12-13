/**
 * Rejection reason: stored on the expense with the status change (atomically),
 * returned by list/detail endpoints, emailed exactly as before.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";

jest.unstable_mockModule("../../src/utils/emailService.js", () => ({
  sendExpenseApprovedEmail: jest.fn(async () => ({ success: true })),
  sendExpenseRejectedEmail: jest.fn(async () => ({ success: true })),
  sendBudgetAlertEmail: jest.fn(async () => ({ success: true })),
  sendInvitationEmail: jest.fn(async () => ({ success: true })),
  sendPasswordResetEmail: jest.fn(async () => ({ success: true })),
  sendVerificationEmail: jest.fn(async () => ({ success: true })),
  sendWeeklyDigestEmail: jest.fn(async () => ({ success: true })),
}));

const mail = await import("../../src/utils/emailService.js");
const { default: app } = await import("../../src/app.js");
const { default: Expense, EXPENSE_TRANSITIONS } = await import("../../src/models/expense.js");
const { default: AuditLog } = await import("../../src/models/auditLog.js");
const { authHeader, createCompanyWithAdmin, createMember, createExpense } = await import("../helpers/factories.js");

const reject = (expense, user, body) =>
  request(app).post(`/api/expenses/${expense._id}/reject`).set(authHeader(user)).send(body);

describe("Rejection reason", () => {
  let a, member, expense;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
    expense = await createExpense(a.company, member, { description: "Team dinner" });
  });

  it("stores the reason, who rejected and when; returns it; emails the same reason", async () => {
    const before = Date.now();

    const res = await reject(expense, a.admin, { reason: "  Missing itemised receipt  " });

    expect(res.status).toBe(200);
    expect(res.body.expense).toMatchObject({ status: "rejected", rejectionReason: "Missing itemised receipt" });

    const stored = await Expense.findById(expense._id);
    expect(stored.rejectionReason).toBe("Missing itemised receipt");
    expect(stored.rejectedBy.toString()).toBe(a.admin._id.toString());
    expect(stored.rejectedAt.getTime()).toBeGreaterThanOrEqual(before);

    expect(mail.sendExpenseRejectedEmail).toHaveBeenCalledTimes(1);
    const [, recipient, emailedReason] = mail.sendExpenseRejectedEmail.mock.calls[0];
    expect(recipient.email).toBe(member.email);
    expect(emailedReason).toBe("Missing itemised receipt");
  });

  it("returns the reason from the detail and list endpoints", async () => {
    await reject(expense, a.admin, { reason: "Duplicate of an earlier claim" });

    const detail = await request(app).get(`/api/expenses/${expense._id}`).set(authHeader(member));
    const list = await request(app).get("/api/expenses?status=rejected").set(authHeader(member));

    expect(detail.status).toBe(200);
    expect(detail.body.expense.rejectionReason).toBe("Duplicate of an earlier claim");
    expect(detail.body.expense.rejectedBy).toMatchObject({ email: a.admin.email });
    expect(list.body.expenses.map((e) => e.rejectionReason)).toEqual(["Duplicate of an earlier claim"]);
  });

  it("keeps the previous reason in the audit log", async () => {
    await reject(expense, a.admin, { reason: "Over the meal limit" });

    const log = await AuditLog.findOne({ action: "REJECT", entityId: expense._id });

    expect(log.details.reason).toBe("Over the meal limit");
  });

  it.each([
    ["missing", {}],
    ["empty", { reason: "" }],
    ["whitespace only", { reason: "   " }],
    ["too long", { reason: "x".repeat(1001) }],
  ])("rejects a %s reason with 400 and changes nothing", async (_name, body) => {
    const res = await reject(expense, a.admin, body);

    expect(res.status).toBe(400);
    expect(res.body.errors[0].field).toBe("reason");
    expect((await Expense.findById(expense._id)).status).toBe("pending");
    expect(mail.sendExpenseRejectedEmail).not.toHaveBeenCalled();
  });

  it.each(["approved", "paid", "rejected"])("refuses to reject a %s expense (409) and writes no reason", async (status) => {
    await Expense.updateOne({ _id: expense._id }, { status });

    const res = await reject(expense, a.admin, { reason: "Too late" });

    expect(res.status).toBe(409);
    const stored = await Expense.findById(expense._id);
    expect(stored.status).toBe(status);
    expect(stored.rejectionReason).toBeUndefined();
  });

  it("another company can neither reject nor read the expense or its reason (404)", async () => {
    await reject(expense, a.admin, { reason: "Internal note about this claim" });
    const pending = await createExpense(a.company, member);
    const b = await createCompanyWithAdmin("Beta");

    const rejectRes = await reject(pending, b.admin, { reason: "Hijack" });
    const readRes = await request(app).get(`/api/expenses/${expense._id}`).set(authHeader(b.admin));

    expect(rejectRes.status).toBe(404);
    expect(readRes.status).toBe(404);
    expect(JSON.stringify(readRes.body)).not.toContain("Internal note");
    expect((await Expense.findById(pending._id)).rejectionReason).toBeUndefined();
  });

  it("the submitter still cannot reject their own expense", async () => {
    const own = await createExpense(a.company, a.admin);

    const res = await reject(own, a.admin, { reason: "Changed my mind" });

    expect(res.status).toBe(403);
  });

  it("two concurrent rejections: exactly one stores its reason", async () => {
    const otherAdmin = await createMember(a.company, { globalRole: "admin" });

    const results = await Promise.all([
      reject(expense, a.admin, { reason: "Reason one" }),
      reject(expense, otherAdmin, { reason: "Reason two" }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200).body.expense.rejectionReason;
    expect((await Expense.findById(expense._id)).rejectionReason).toBe(winner);
  });

  describe("leaving the rejected state", () => {
    it("the state machine currently has no way out of rejected (re-submit not supported)", () => {
      expect(EXPENSE_TRANSITIONS.rejected).toEqual([]);
    });

    it("any transition out of rejected clears the stale reason (ready for a re-submit flow)", async () => {
      await reject(expense, a.admin, { reason: "Wrong category" });
      const rejected = await Expense.findById(expense._id);

      // Simulate a future rejected → pending transition through transitionTo
      EXPENSE_TRANSITIONS.rejected.push("pending");
      try {
        const reopened = await rejected.transitionTo("pending", a.admin);

        expect(reopened.status).toBe("pending");
        expect(reopened.rejectionReason).toBeUndefined();
        expect(reopened.rejectedBy).toBeUndefined();
        expect(reopened.rejectedAt).toBeUndefined();
      } finally {
        EXPENSE_TRANSITIONS.rejected.pop();
      }
    });
  });
});
