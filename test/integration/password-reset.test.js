/**
 * Password reset: POST /api/auth/forgot-password + POST /api/auth/reset-password.
 * The mailer is mocked; the raw token is taken from the mocked send call.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import express from "express";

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
const { default: User } = await import("../../src/models/user.js");
const { default: VerificationToken } = await import("../../src/models/verificationToken.js");
const { hashToken } = await import("../../src/services/tokens.js");
const { createForgotPasswordLimiter } = await import("../../src/middleware/rateLimiter.js");
const { TEST_PASSWORD, tokenFor, createCompanyWithAdmin, createMember } = await import("../helpers/factories.js");

const forgot = (email) => request(app).post("/api/auth/forgot-password").send({ email });
const reset = (token, newPassword = "BrandNew123") =>
  request(app).post("/api/auth/reset-password").send({ token, newPassword });
const loginStatus = async (email, password) =>
  (await request(app).post("/api/auth/login").send({ email, password })).status;

// forgot-password finishes its work after responding; wait for it
const waitFor = async (check, timeoutMs = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out waiting");
};

const requestResetToken = async (user) => {
  const before = mail.sendPasswordResetEmail.mock.calls.length;
  await forgot(user.email);
  await waitFor(() => mail.sendPasswordResetEmail.mock.calls.length > before);
  return mail.sendPasswordResetEmail.mock.calls.at(-1)[1];
};

const GENERIC = { success: true, message: "If an account exists for that email, a password reset link has been sent." };

describe("Password reset", () => {
  let a, alice, bob;

  beforeEach(async () => {
    mail.sendPasswordResetEmail.mockImplementation(async () => ({ success: true }));
    a = await createCompanyWithAdmin("Alpha");
    alice = await createMember(a.company);
    bob = await createMember(a.company);
  });

  describe("forgot-password", () => {
    it("known email: generic 200, token stored hashed, link emailed", async () => {
      const res = await forgot(alice.email);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(GENERIC);
      await waitFor(() => mail.sendPasswordResetEmail.mock.calls.length === 1);

      const [user, rawToken, expiresIn] = mail.sendPasswordResetEmail.mock.calls[0];
      expect(user.email).toBe(alice.email);
      expect(expiresIn).toBe("1 hour");
      const stored = await VerificationToken.findOne({ userId: alice._id, type: "password_reset" });
      expect(stored.tokenHash).toBe(hashToken(rawToken));
      expect(stored.tokenHash).not.toBe(rawToken);
      expect(stored.email).toBe(alice.email);
      expect(stored.expiresAt.getTime() - Date.now()).toBeGreaterThan(59 * 60 * 1000);
      expect(stored.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000);
    });

    it("unknown email: identical response, no token, no email", async () => {
      const known = await forgot(alice.email);
      await waitFor(() => mail.sendPasswordResetEmail.mock.calls.length === 1);

      const unknown = await forgot("nobody@example.com");
      await new Promise((r) => setTimeout(r, 200));

      expect(unknown.status).toBe(known.status);
      expect(unknown.body).toEqual(known.body);
      expect(mail.sendPasswordResetEmail).toHaveBeenCalledTimes(1);
      expect(await VerificationToken.countDocuments()).toBe(1);
    });

    it("responds before any account-dependent work (no timing difference)", async () => {
      let release;
      const held = new Promise((r) => (release = r));
      mail.sendPasswordResetEmail.mockImplementation(async () => {
        await held; // the email for a known account is still "sending"
        return { success: true };
      });

      const res = await forgot(alice.email);

      expect(res.status).toBe(200); // arrived while the send is still pending
      await waitFor(() => mail.sendPasswordResetEmail.mock.calls.length === 1);
      release();
    });

    it("sends nothing for a deactivated account", async () => {
      await User.updateOne({ _id: alice._id }, { isActive: false });

      const res = await forgot(alice.email);
      await new Promise((r) => setTimeout(r, 200));

      expect(res.body).toEqual(GENERIC);
      expect(mail.sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    it("the latest link wins: requesting again invalidates the previous token", async () => {
      const first = await requestResetToken(alice);
      const second = await requestResetToken(alice);

      expect((await reset(first)).status).toBe(400);
      expect((await reset(second)).status).toBe(200);
      expect(await VerificationToken.countDocuments({ userId: alice._id })).toBe(1);
    });

    it("rejects an invalid email format with 400", async () => {
      const res = await forgot("not-an-email");

      expect(res.status).toBe(400);
    });
  });

  describe("reset-password", () => {
    it("sets the new password, revokes every session, and is single-use", async () => {
      const oldJwt = tokenFor(alice);
      expect((await request(app).get("/api/auth/profile").set({ Authorization: `Bearer ${oldJwt}` })).status).toBe(200);
      const rawToken = await requestResetToken(alice);

      const res = await reset(rawToken, "BrandNew123");

      expect(res.status).toBe(200);
      expect(res.body.token).toBeUndefined(); // no auto-login
      expect(await loginStatus(alice.email, "BrandNew123")).toBe(200);
      expect(await loginStatus(alice.email, TEST_PASSWORD)).toBe(401);
      expect((await User.findById(alice._id)).tokenVersion).toBe(1);
      expect((await request(app).get("/api/auth/profile").set({ Authorization: `Bearer ${oldJwt}` })).status).toBe(401);

      const reuse = await reset(rawToken, "Another123");
      expect(reuse.status).toBe(400);
      expect(reuse.body.error).toBe("Invalid or expired reset token");
      expect((await VerificationToken.findOne({ userId: alice._id })).usedAt).toBeInstanceOf(Date);
    });

    it("rejects an expired token with the same generic message", async () => {
      const rawToken = await requestResetToken(alice);
      await VerificationToken.updateOne({ userId: alice._id }, { expiresAt: new Date(Date.now() - 1000) });

      const res = await reset(rawToken);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Invalid or expired reset token");
      expect(await loginStatus(alice.email, TEST_PASSWORD)).toBe(200);
    });

    it("rejects an unknown token with the same generic message", async () => {
      const res = await reset("a".repeat(64));

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Invalid or expired reset token");
    });

    it("user A's token only ever resets user A", async () => {
      const aliceToken = await requestResetToken(alice);

      await reset(aliceToken, "AliceNew123");

      expect(await loginStatus(alice.email, "AliceNew123")).toBe(200);
      expect(await loginStatus(bob.email, TEST_PASSWORD)).toBe(200);
      expect((await User.findById(bob._id)).tokenVersion).toBe(0);
    });

    it("rejects the token if the account's email changed after it was sent", async () => {
      const rawToken = await requestResetToken(alice);
      await User.updateOne({ _id: alice._id }, { email: "alice.new@example.com" });

      const res = await reset(rawToken);

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("Invalid or expired reset token");
    });

    it("concurrent use of one token: exactly one succeeds", async () => {
      const rawToken = await requestResetToken(alice);

      const results = await Promise.all([reset(rawToken, "FirstPass123"), reset(rawToken, "SecondPass123")]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
      expect((await User.findById(alice._id)).tokenVersion).toBe(1);
    });

    it("a weak new password is rejected without burning the token", async () => {
      const rawToken = await requestResetToken(alice);

      const weak = await reset(rawToken, "short");
      const ok = await reset(rawToken, "GoodPassword1");

      expect(weak.status).toBe(400);
      expect(ok.status).toBe(200);
    });
  });

  describe("rate limiting (5 per hour per email)", () => {
    const limitedApp = () => {
      const testApp = express();
      testApp.use(express.json());
      testApp.post("/forgot", createForgotPasswordLimiter({ skip: () => false }), (req, res) => res.json(GENERIC));
      return testApp;
    };

    it("returns 429 after 5 requests for the same address, regardless of letter case", async () => {
      const testApp = limitedApp();
      const statuses = [];
      for (let i = 0; i < 6; i++) {
        const email = i % 2 ? "Victim@Example.com" : "victim@example.com";
        statuses.push((await request(testApp).post("/forgot").send({ email })).status);
      }

      expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
      expect((await request(testApp).post("/forgot").send({ email: "other@example.com" })).status).toBe(200);
    });
  });
});
