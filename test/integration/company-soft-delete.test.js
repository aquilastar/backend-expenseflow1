/**
 * Company soft delete (deletedAt) and restore; ?force=true keeps the permanent cascade.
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
const { default: Company } = await import("../../src/models/company.js");
const { default: User } = await import("../../src/models/user.js");
const { default: Expense } = await import("../../src/models/expense.js");
const { default: Invitation } = await import("../../src/models/invitation.js");
const { runWeeklyDigest } = await import("../../src/services/weeklyDigest.js");
const { runRecurringExpenses } = await import("../../src/services/recurringExpenses.js");
const { authHeader, createCompanyWithAdmin, createMember, createExpense } = await import("../helpers/factories.js");

const softDelete = (company, user) => request(app).delete(`/api/companies/${company._id}`).set(authHeader(user));
const restore = (company, user) => request(app).post(`/api/companies/${company._id}/restore`).set(authHeader(user));

describe("Company soft delete", () => {
  let a, member, expense;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
    expense = await createExpense(a.company, member);
  });

  it("sets deletedAt/deletedBy and keeps all data", async () => {
    const res = await softDelete(a.company, a.admin);

    expect(res.status).toBe(200);
    expect(res.body.company.deletedAt).toBeDefined();
    const stored = await Company.findById(a.company._id);
    expect(stored.deletedAt).toBeInstanceOf(Date);
    expect(stored.deletedBy.toString()).toBe(a.admin._id.toString());
    expect(stored.isActive).toBe(false);
    expect(await Expense.exists({ _id: expense._id })).not.toBeNull();
    expect((await User.findById(member._id)).companyId.toString()).toBe(a.company._id.toString());
  });

  it("blocks company data for its members, but not their own profile or the company record", async () => {
    await softDelete(a.company, a.admin);

    const expenses = await request(app).get("/api/expenses").set(authHeader(member));
    const adminExpenses = await request(app).get("/api/expenses").set(authHeader(a.admin));
    const profile = await request(app).get("/api/auth/profile").set(authHeader(member));
    const company = await request(app).get("/api/companies").set(authHeader(a.admin));

    expect(expenses.status).toBe(403);
    expect(expenses.body.code).toBe("COMPANY_DEACTIVATED");
    expect(adminExpenses.status).toBe(403);
    expect(profile.status).toBe(200);
    expect(company.status).toBe(200);
    expect(company.body.company.deletedAt).toBeTruthy();
  });

  it("deleting twice is refused with 409", async () => {
    await softDelete(a.company, a.admin);

    expect((await softDelete(a.company, a.admin)).status).toBe(409);
  });

  it("restore re-enables access and is refused once active again (409)", async () => {
    await softDelete(a.company, a.admin);

    const res = await restore(a.company, a.admin);

    expect(res.status).toBe(200);
    expect(res.body.company).toMatchObject({ deletedAt: null, isActive: true });
    expect((await request(app).get("/api/expenses").set(authHeader(member))).status).toBe(200);
    const stored = await Company.findById(a.company._id);
    expect(stored.restoredBy.toString()).toBe(a.admin._id.toString());

    expect((await restore(a.company, a.admin)).status).toBe(409);
  });

  it("only the owner admin may delete or restore", async () => {
    expect((await softDelete(a.company, member)).status).toBe(403);
    await softDelete(a.company, a.admin);
    expect((await restore(a.company, member)).status).toBe(403);
  });

  it("another company's admin can't delete or restore", async () => {
    const b = await createCompanyWithAdmin("Beta");

    expect((await softDelete(a.company, b.admin)).status).toBe(403);
    await softDelete(a.company, a.admin);
    expect((await restore(a.company, b.admin)).status).toBe(403);
    expect((await Company.findById(a.company._id)).deletedAt).toBeInstanceOf(Date);
  });

  it("?force=true still performs the permanent cascading delete", async () => {
    const res = await request(app).delete(`/api/companies/${a.company._id}?force=true`).set(authHeader(a.admin));

    expect(res.status).toBe(200);
    expect(res.body.deleted).toMatchObject({ company: 1, expenses: 1 });
    expect(await Company.exists({ _id: a.company._id })).toBeNull();
    expect(await Expense.exists({ _id: expense._id })).toBeNull();
  });

  it("a soft-deleted company can still be permanently deleted by its owner", async () => {
    await softDelete(a.company, a.admin);

    const res = await request(app).delete(`/api/companies/${a.company._id}?force=true`).set(authHeader(a.admin));

    expect(res.status).toBe(200);
    expect(await Company.exists({ _id: a.company._id })).toBeNull();
  });

  it("isActive can no longer be toggled through the company update", async () => {
    await request(app).put(`/api/companies/${a.company._id}`).set(authHeader(a.admin)).send({ isActive: false });

    expect((await Company.findById(a.company._id)).isActive).toBe(true);
  });

  describe("scheduled jobs and invitations skip soft-deleted companies", () => {
    let b;

    beforeEach(async () => {
      b = await createCompanyWithAdmin("Beta");
      await createMember(b.company);
      await Company.updateOne({ _id: a.company._id }, { deletedAt: new Date(), isActive: false });
    });

    it("weekly digest", async () => {
      const summary = await runWeeklyDigest({ now: new Date() });

      expect(summary.companies).toBe(1); // only Beta
      const recipients = mail.sendWeeklyDigestEmail.mock.calls.map(([u]) => u.companyId.toString());
      expect(recipients.every((id) => id === b.company._id.toString())).toBe(true);
    });

    it("recurring expenses", async () => {
      const past = new Date(Date.now() - 40 * 24 * 3600 * 1000);
      const sourceA = await createExpense(a.company, member, { isRecurring: true, recurrenceInterval: "monthly", date: past });
      const bUser = await createMember(b.company);
      const sourceB = await createExpense(b.company, bUser, { isRecurring: true, recurrenceInterval: "monthly", date: past });

      await runRecurringExpenses({ now: new Date() });

      expect(await Expense.countDocuments({ seriesId: sourceA._id })).toBe(0);
      expect(await Expense.countDocuments({ seriesId: sourceB._id })).toBe(1);
    });

    it("an invitation into a soft-deleted company can't be used", async () => {
      const { token, tokenHash } = Invitation.newToken();
      await Invitation.create({ email: "late@example.com", companyId: a.company._id, invitedBy: a.admin._id, tokenHash });

      const res = await request(app)
        .post("/api/auth/register")
        .send({ email: "late@example.com", password: "Password123", firstName: "L", lastName: "U", invitationToken: token });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Invalid or expired invitation");
    });
  });
});
