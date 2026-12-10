/**
 * NoSQL injection: operator payloads in bodies and query strings must be
 * neutralised (mongoSanitize strips `$` keys after body parsing, and Mongoose
 * `sanitizeFilter` rejects operator objects that reach a query).
 *
 * Security properties are asserted strictly (no token, no account, no leak).
 * Login still answers a stripped payload with a 500 instead of a 400 (the
 * controller calls `email.toLowerCase()` on `{}`); recorded with `it.failing`.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import mongoose from "mongoose";
import app from "../../src/app.js";
import User from "../../src/models/user.js";
import Invitation from "../../src/models/invitation.js";
import {
  TEST_PASSWORD,
  authHeader,
  createCompanyWithAdmin,
  createExpense,
} from "../helpers/factories.js";

describe("NoSQL injection", () => {
  let a, b;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    b = await createCompanyWithAdmin("Beta");
    await createExpense(a.company, a.admin, { description: "Alpha expense" });
    await createExpense(b.company, b.admin, { description: "Beta expense" });
  });

  describe("Login", () => {
    it("sanity: valid credentials still log in", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email: a.admin.email, password: TEST_PASSWORD });

      expect(res.status).toBe(200);
      expect(res.body.token).toBeDefined();
    });

    it.each([
      ["$ne", { $ne: null }],
      ["$gt", { $gt: "" }],
    ])("does not log in with an email %s operator", async (_name, payload) => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email: payload, password: TEST_PASSWORD });

      expect(res.status).not.toBe(200);
      expect(res.body.token).toBeUndefined();
      expect(res.body.user).toBeUndefined();
    });

    it("does not log in with a password $ne operator", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email: a.admin.email, password: { $ne: null } });

      expect(res.status).not.toBe(200);
      expect(res.body.token).toBeUndefined();
    });

    // Known issue: the stripped payload becomes `{}`, `email.toLowerCase` throws → 500.
    it.failing("answers an operator payload with 400 rather than 500", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email: { $ne: null }, password: TEST_PASSWORD });

      expect(res.status).toBe(400);
    });
  });

  describe("Register with an invitation token operator", () => {
    const victim = "invited.person@example.com";

    beforeEach(async () => {
      await Invitation.create({
        email: victim,
        companyId: b.company._id,
        invitedBy: b.admin._id,
        tokenHash: Invitation.newToken().tokenHash,
      });
    });

    it("cannot hijack another company's pending invitation", async () => {
      const res = await request(app).post("/api/auth/register").send({
        email: victim,
        password: "Attacker123",
        firstName: "Eve",
        lastName: "Attacker",
        invitationToken: { $ne: null },
      });

      expect(res.status).not.toBe(201);
      expect(res.body.token).toBeUndefined();
      expect(await User.findOne({ email: victim })).toBeNull();
      expect((await Invitation.findOne({ email: victim })).status).toBe("pending");
    });

    // The stripped token arrives as `{}` → CastError → mapped to 400 by the error handler
    it("answers the stripped token with 400", async () => {
      const res = await request(app).post("/api/auth/register").send({
        email: victim,
        password: "Attacker123",
        firstName: "Eve",
        lastName: "Attacker",
        invitationToken: { $ne: null },
      });

      expect(res.status).toBe(400);
    });
  });

  describe("Query-string operators", () => {
    it("ignores ?companyId[$ne]= and returns only the caller's expenses", async () => {
      const res = await request(app)
        .get("/api/expenses?companyId[$ne]=x")
        .set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.expenses.map((e) => e.description)).toEqual(["Alpha expense"]);
    });

    it("does not leak other tenants' expenses through ?status[$ne]=", async () => {
      const res = await request(app)
        .get("/api/expenses?status[$ne]=approved")
        .set(authHeader(a.admin));

      // `$ne` is stripped to `{}`, which fails to cast → 400, never a filtered result
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain("Beta expense");
      expect(res.body.expenses).toBeUndefined();
    });

    it("does not leak other tenants' audit logs through ?companyId[$ne]=", async () => {
      const res = await request(app)
        .get(`/api/audit-logs/entity/Company/${b.company._id}?companyId[$ne]=x`)
        .set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.logs).toEqual([]);
    });
  });

  describe("Mongoose sanitizeFilter (defense in depth)", () => {
    it("rejects an operator object that reaches a query directly", async () => {
      // app.js sets sanitizeFilter globally; importing it above applies the setting
      expect(mongoose.get("sanitizeFilter")).toBe(true);
      await expect(Invitation.findOne({ tokenHash: { $ne: null } })).rejects.toThrow(/Cast to string failed/);
      await expect(User.findOne({ email: { $gt: "" } })).rejects.toThrow(/Cast to string failed/);
    });
  });
});
