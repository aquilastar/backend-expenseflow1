/**
 * Request validation (src/middleware/validate.js + src/validation/schemas.js):
 * invalid payloads → 400 with errors: [{ field, message }], valid payloads pass,
 * unknown properties are stripped (no mass assignment).
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import Expense from "../../src/models/expense.js";
import User from "../../src/models/user.js";
import { authHeader, createCompanyWithAdmin, createMember } from "../helpers/factories.js";

const validExpense = {
  amount: "42.50",
  category: "Travel",
  department: "Operations",
  description: "Taxi to client",
};

describe("Request validation", () => {
  let a, member;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
  });

  describe("invalid payloads → 400 with field errors", () => {
    it("lists every invalid field of an expense", async () => {
      const res = await request(app)
        .post("/api/expenses")
        .set(authHeader(member))
        .send({ amount: -5, category: "Yachts", description: "" });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ success: false, status: "fail", error: "Validation failed" });
      const fields = res.body.errors.map((e) => e.field).sort();
      expect(fields).toEqual(["amount", "category", "department", "description"]);
      for (const e of res.body.errors) expect(typeof e.message).toBe("string");
      expect(await Expense.countDocuments()).toBe(0);
    });

    it("rejects a weak password at registration", async () => {
      const res = await request(app)
        .post("/api/auth/register")
        .send({ email: "new@example.com", password: "short", firstName: "N", lastName: "U" });

      expect(res.status).toBe(400);
      expect(res.body.errors.map((e) => e.message)).toEqual(
        expect.arrayContaining(["Password must be at least 8 characters"]),
      );
    });

    it("rejects a budget whose end date is before its start date", async () => {
      const res = await request(app)
        .post("/api/budgets")
        .set(authHeader(a.admin))
        .send({ category: "Travel", amount: 100, startDate: "2026-02-01", endDate: "2026-01-01" });

      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: "endDate", message: "endDate must be after startDate" }]);
    });

    it("rejects javascript: URLs for avatars", async () => {
      const res = await request(app)
        .put("/api/auth/profile")
        .set(authHeader(member))
        .send({ avatar: "javascript:alert(1)" });

      expect(res.status).toBe(400);
      expect(res.body.errors[0].field).toBe("avatar");
    });

    it.each([
      ["/api/expenses?limit=0", "limit"],
      ["/api/expenses?limit=501", "limit"],
      ["/api/expenses?status=lost", "status"],
      ["/api/analytics/overview?months=abc", "months"],
      ["/api/analytics/trends?months=0", "months"],
    ])("validates query strings: %s", async (url, field) => {
      const res = await request(app).get(url).set(authHeader(a.admin));

      expect(res.status).toBe(400);
      expect(res.body.errors[0].field).toBe(field);
    });
  });

  describe("valid payloads pass through", () => {
    it("creates an expense and coerces the amount to a number", async () => {
      const res = await request(app).post("/api/expenses").set(authHeader(member)).send(validExpense);

      expect(res.status).toBe(201);
      expect(res.body.expense.amount).toBe(42.5);
      expect(res.body.expense.description).toBe("Taxi to client");
    });

    it("normalizes the email at registration", async () => {
      const res = await request(app)
        .post("/api/auth/register")
        .send({ email: "  New.User@Example.COM ", password: "Password123", firstName: "N", lastName: "U" });

      expect(res.status).toBe(201);
      expect(res.body.user.email).toBe("new.user@example.com");
    });
  });

  describe("unknown properties are stripped (no mass assignment)", () => {
    it("ignores companyId, status and approvedBy on expense creation", async () => {
      const b = await createCompanyWithAdmin("Beta");

      const res = await request(app)
        .post("/api/expenses")
        .set(authHeader(member))
        .send({ ...validExpense, companyId: b.company._id, status: "approved", approvedBy: a.admin._id, isAdmin: true });

      expect(res.status).toBe(201);
      const stored = await Expense.findById(res.body.expense._id);
      expect(stored.companyId.toString()).toBe(a.company._id.toString());
      expect(stored.status).toBe("pending");
      expect(stored.approvedBy).toBeUndefined();
    });

    it("ignores globalRole, companyId and tokenVersion on profile update", async () => {
      const b = await createCompanyWithAdmin("Beta");

      const res = await request(app)
        .put("/api/auth/profile")
        .set(authHeader(member))
        .send({ firstName: "Renamed", globalRole: "admin", companyId: b.company._id, tokenVersion: 99 });

      expect(res.status).toBe(200);
      const stored = await User.findById(member._id);
      expect(stored.firstName).toBe("Renamed");
      expect(stored.globalRole).toBe("manager");
      expect(stored.companyId.toString()).toBe(a.company._id.toString());
      expect(stored.tokenVersion).toBe(0);
    });

    it("ignores registerAsAdmin-style escalation fields it does not know", async () => {
      const res = await request(app)
        .post("/api/auth/register")
        .send({ email: "x@example.com", password: "Password123", firstName: "X", lastName: "Y", globalRole: "admin", companyId: a.company._id });

      expect(res.status).toBe(201);
      expect(res.body.user.globalRole).toBe("manager");
      expect(res.body.user.companyId).toBeNull();
    });
  });
});
