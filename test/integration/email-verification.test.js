/**
 * Email verification: token issued at registration, POST /api/auth/verify-email,
 * POST /api/auth/resend-verification. The mailer is mocked.
 */
import { jest, describe, it, expect } from "@jest/globals";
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
const { default: User } = await import("../../src/models/user.js");
const { default: Invitation } = await import("../../src/models/invitation.js");
const { default: VerificationToken } = await import("../../src/models/verificationToken.js");
const { hashToken } = await import("../../src/services/tokens.js");
const { createCompanyWithAdmin } = await import("../helpers/factories.js");

const register = (email = "new.user@example.com", extra = {}) =>
  request(app)
    .post("/api/auth/register")
    .send({ email, password: "Password123", firstName: "New", lastName: "User", ...extra });
const verify = (token) => request(app).post("/api/auth/verify-email").send({ token });
const resend = (jwt) => request(app).post("/api/auth/resend-verification").set({ Authorization: `Bearer ${jwt}` });
const lastVerifyToken = () => mail.sendVerificationEmail.mock.calls.at(-1)[1];
const isVerified = async (email) => (await User.findOne({ email })).emailVerified;

describe("Email verification", () => {
  it("registration issues a 24-hour token and emails the link", async () => {
    const res = await register();

    expect(res.status).toBe(201);
    expect(res.body.user.emailVerified).toBe(false);
    expect(mail.sendVerificationEmail).toHaveBeenCalledTimes(1);
    const [user, rawToken, expiresIn] = mail.sendVerificationEmail.mock.calls[0];
    expect(user.email).toBe("new.user@example.com");
    expect(expiresIn).toBe("24 hours");

    const stored = await VerificationToken.findOne({ type: "email_verify" });
    expect(stored.tokenHash).toBe(hashToken(rawToken));
    expect(stored.email).toBe("new.user@example.com");
    expect(stored.expiresAt.getTime() - Date.now()).toBeGreaterThan(23.9 * 60 * 60 * 1000);
  });

  it("a valid token verifies the email, once", async () => {
    await register();
    const token = lastVerifyToken();

    const res = await verify(token);

    expect(res.status).toBe(200);
    expect(await isVerified("new.user@example.com")).toBe(true);

    const reuse = await verify(token);
    expect(reuse.status).toBe(400);
    expect(reuse.body.error).toBe("Verification link is invalid or has expired");
  });

  it("rejects an expired token", async () => {
    await register();
    await VerificationToken.updateOne({ type: "email_verify" }, { expiresAt: new Date(Date.now() - 1000) });

    const res = await verify(lastVerifyToken());

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Verification link is invalid or has expired");
    expect(await isVerified("new.user@example.com")).toBe(false);
  });

  it("rejects the link if the email changed after it was sent", async () => {
    await register();
    const token = lastVerifyToken();
    await User.updateOne({ email: "new.user@example.com" }, { email: "changed@example.com" });

    const res = await verify(token);

    expect(res.status).toBe(400);
    expect(await isVerified("changed@example.com")).toBe(false);
  });

  it("rejects an unknown token with the same message", async () => {
    const res = await verify("f".repeat(64));

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Verification link is invalid or has expired");
  });

  it("a password-reset token can't be used to verify an email", async () => {
    const res1 = await register();
    const user = await User.findById(res1.body.user.id);
    await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    for (let i = 0; i < 100 && mail.sendPasswordResetEmail.mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const resetToken = mail.sendPasswordResetEmail.mock.calls[0][1];

    expect((await verify(resetToken)).status).toBe(400);
    expect(user.emailVerified).toBe(false);
  });

  describe("resend-verification", () => {
    it("sends a new link and the previous one stops working", async () => {
      const res = await register();
      const first = lastVerifyToken();

      const again = await resend(res.body.token);

      expect(again.status).toBe(200);
      expect(mail.sendVerificationEmail).toHaveBeenCalledTimes(2);
      const second = lastVerifyToken();
      expect(second).not.toBe(first);
      expect((await verify(first)).status).toBe(400);
      expect((await verify(second)).status).toBe(200);
    });

    it("returns 409 once the email is verified", async () => {
      const res = await register();
      await verify(lastVerifyToken());

      const again = await resend(res.body.token);

      expect(again.status).toBe(409);
      expect(again.body.error).toBe("Email is already verified");
    });

    it("requires authentication", async () => {
      const res = await request(app).post("/api/auth/resend-verification");

      expect(res.status).toBe(401);
    });
  });

  it("registration through an invitation counts as verified and sends no verification email", async () => {
    const { admin, company } = await createCompanyWithAdmin("Alpha");
    const { token, tokenHash } = Invitation.newToken();
    await Invitation.create({ email: "invited@example.com", companyId: company._id, invitedBy: admin._id, tokenHash });

    const res = await register("invited@example.com", { invitationToken: token });

    expect(res.status).toBe(201);
    expect(res.body.user.emailVerified).toBe(true);
    expect(mail.sendVerificationEmail).not.toHaveBeenCalled();
  });

  it("existing users without the field read as unverified", async () => {
    const res = await register();
    await User.collection.updateOne({ email: "new.user@example.com" }, { $unset: { emailVerified: "" } });

    const profile = await request(app).get("/api/auth/profile").set({ Authorization: `Bearer ${res.body.token}` });

    expect(profile.body.user.emailVerified).toBe(false);
  });
});
