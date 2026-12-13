/**
 * Weekly digest: tenant-scoped, one email per recipient, idempotent per ISO week,
 * per-recipient failures isolated; scheduler registration is skipped in tests.
 * Mailer and node-cron are mocked.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import request from "supertest";
import mongoose from "mongoose";

jest.unstable_mockModule("../../src/utils/emailService.js", () => ({
  sendExpenseApprovedEmail: jest.fn(async () => ({ success: true })),
  sendExpenseRejectedEmail: jest.fn(async () => ({ success: true })),
  sendBudgetAlertEmail: jest.fn(async () => ({ success: true })),
  sendInvitationEmail: jest.fn(async () => ({ success: true })),
  sendPasswordResetEmail: jest.fn(async () => ({ success: true })),
  sendVerificationEmail: jest.fn(async () => ({ success: true })),
  sendWeeklyDigestEmail: jest.fn(async () => ({ success: true })),
}));

const schedule = jest.fn(() => ({ stop: jest.fn() }));
jest.unstable_mockModule("node-cron", () => ({
  default: { schedule, validate: (expr) => expr !== "not a cron" },
}));

const mail = await import("../../src/utils/emailService.js");
const { default: app } = await import("../../src/app.js");
const { default: config } = await import("../../src/config/env.js");
const { default: User } = await import("../../src/models/user.js");
const { default: DigestRun } = await import("../../src/models/digestRun.js");
const { runWeeklyDigest, previousWeek } = await import("../../src/services/weeklyDigest.js");
const { startWeeklyDigestJob, stopWeeklyDigestJob } = await import("../../src/jobs/weeklyDigest.js");
const { authHeader, createCompanyWithAdmin, createMember, createExpense } = await import("../helpers/factories.js");

// Monday 2026-12-14 09:00 UTC → the digest covers 2026-W50 (Dec 7–13)
const NOW = new Date("2026-12-14T09:00:00Z");
const inLastWeek = (day) => new Date(Date.UTC(2026, 11, day, 12)); // Dec 7..13

const digestCalls = () =>
  mail.sendWeeklyDigestEmail.mock.calls.map(([user, stats]) => ({ email: user.email, stats }));

describe("Weekly digest", () => {
  let a, b, alice, bob, eve;

  beforeEach(async () => {
    await DigestRun.init();
    a = await createCompanyWithAdmin("Alpha");
    alice = await createMember(a.company, { firstName: "Alice" });
    bob = await createMember(a.company, { firstName: "Bob" });
    b = await createCompanyWithAdmin("Beta");
    eve = await createMember(b.company, { firstName: "Eve" });

    await createExpense(a.company, alice, { amount: 100, category: "Travel", date: inLastWeek(8), status: "approved" });
    await createExpense(a.company, bob, { amount: 40, category: "Software", date: inLastWeek(10) });
    await createExpense(a.company, bob, { amount: 999, category: "Hardware", date: inLastWeek(11), status: "rejected" });
    await createExpense(a.company, alice, { amount: 500, category: "Rent", date: new Date("2026-11-20T12:00:00Z") }); // older week
    await createExpense(b.company, eve, { amount: 7777, category: "Travel", date: inLastWeek(9) });
  });

  it("covers the previous ISO week", () => {
    expect(previousWeek(NOW)).toEqual({
      week: "2026-W50",
      weekStart: new Date("2026-12-07T00:00:00.000Z"),
      weekEnd: new Date("2026-12-13T23:59:59.999Z"),
    });
  });

  it("sends one email per active user of each company, with that company's figures only", async () => {
    await User.updateOne({ _id: bob._id }, { isActive: false });

    const summary = await runWeeklyDigest({ now: NOW });

    expect(summary).toEqual({ week: "2026-W50", companies: 2, attempted: 4, sent: 4, failed: 0, skipped: 0 });
    const calls = digestCalls();
    expect(calls.map((c) => c.email).sort()).toEqual([a.admin.email, alice.email, b.admin.email, eve.email].sort());
    expect(calls.map((c) => c.email)).not.toContain(bob.email);

    const alphaStats = calls.find((c) => c.email === alice.email).stats;
    expect(alphaStats).toMatchObject({
      totalSpent: 140, // 100 + 40; the rejected 999 and the older 500 are excluded
      expenseCount: 2,
      topCategory: "Travel",
      pendingCount: 2, // Software 40 (last week) + Rent 500 (pending, older)
    });
    expect(calls.find((c) => c.email === eve.email).stats).toMatchObject({ totalSpent: 7777, expenseCount: 1 });
  });

  it("never gives company A's users company B's numbers", async () => {
    await runWeeklyDigest({ now: NOW });

    for (const { email, stats } of digestCalls()) {
      if ([a.admin.email, alice.email, bob.email].includes(email)) {
        expect(stats.totalSpent).toBe(140);
      }
    }
  });

  it("is idempotent: a second run for the same week sends nothing", async () => {
    const first = await runWeeklyDigest({ now: NOW });
    const second = await runWeeklyDigest({ now: NOW });

    expect(first.sent).toBe(5);
    expect(second).toMatchObject({ attempted: 0, sent: 0, skipped: 5 });
    expect(mail.sendWeeklyDigestEmail).toHaveBeenCalledTimes(5);
    // trusted(): the app runs with sanitizeFilter, which rejects raw operator objects
    expect(await DigestRun.countDocuments({ week: "2026-W50", sentAt: mongoose.trusted({ $ne: null }) })).toBe(5);
  });

  it("two simultaneous runs still send each digest once", async () => {
    const [x, y] = await Promise.all([runWeeklyDigest({ now: NOW }), runWeeklyDigest({ now: NOW })]);

    expect(x.sent + y.sent).toBe(5);
    expect(mail.sendWeeklyDigestEmail).toHaveBeenCalledTimes(5);
  });

  it("the next week is a new digest", async () => {
    await runWeeklyDigest({ now: NOW });
    const nextWeek = await runWeeklyDigest({ now: new Date("2026-12-21T09:00:00Z") });

    expect(nextWeek).toMatchObject({ week: "2026-W51", sent: 5, skipped: 0 });
  });

  it("one failing recipient doesn't stop the others, and is retried on the next run", async () => {
    mail.sendWeeklyDigestEmail.mockImplementation(async (user) =>
      user.email === alice.email ? { success: false, error: "SMTP 550" } : { success: true },
    );

    const first = await runWeeklyDigest({ now: NOW });

    expect(first).toMatchObject({ attempted: 5, sent: 4, failed: 1, skipped: 0 });

    mail.sendWeeklyDigestEmail.mockImplementation(async () => ({ success: true }));
    const retry = await runWeeklyDigest({ now: NOW });

    expect(retry).toMatchObject({ attempted: 1, sent: 1, skipped: 4 });
    expect(mail.sendWeeklyDigestEmail.mock.calls.at(-1)[0].email).toBe(alice.email);
  });

  it("a thrown mailer error is contained the same way", async () => {
    mail.sendWeeklyDigestEmail.mockImplementation(async (user) => {
      if (user.email === bob.email) throw new Error("connection reset");
      return { success: true };
    });

    const summary = await runWeeklyDigest({ now: NOW });

    expect(summary).toMatchObject({ sent: 4, failed: 1 });
    mail.sendWeeklyDigestEmail.mockImplementation(async () => ({ success: true }));
  });

  describe("manual trigger: POST /api/companies/:id/weekly-digest", () => {
    it("sends the digest for the admin's own company only, and is safe to repeat", async () => {
      const res = await request(app).post(`/api/companies/${a.company._id}/weekly-digest`).set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({ companies: 1, sent: 3, failed: 0 });
      expect(digestCalls().map((c) => c.email)).not.toContain(eve.email);

      const again = await request(app).post(`/api/companies/${a.company._id}/weekly-digest`).set(authHeader(a.admin));
      expect(again.body.summary).toMatchObject({ sent: 0, skipped: 3 });
    });

    it("refuses managers and other companies' admins", async () => {
      const manager = await request(app).post(`/api/companies/${a.company._id}/weekly-digest`).set(authHeader(alice));
      const otherAdmin = await request(app).post(`/api/companies/${a.company._id}/weekly-digest`).set(authHeader(b.admin));

      expect(manager.status).toBe(403);
      expect(otherAdmin.status).toBe(403);
      expect(mail.sendWeeklyDigestEmail).not.toHaveBeenCalled();
    });

    it("requires authentication", async () => {
      const res = await request(app).post(`/api/companies/${a.company._id}/weekly-digest`);

      expect(res.status).toBe(401);
    });
  });
});

describe("Scheduler registration", () => {
  const original = { isTest: config.server.isTest, digest: { ...config.digest } };

  afterEach(async () => {
    await stopWeeklyDigestJob();
    config.server.isTest = original.isTest;
    Object.assign(config.digest, original.digest);
    schedule.mockClear();
  });

  it("is never started in the test environment", () => {
    config.digest.enabled = true;

    expect(startWeeklyDigestJob()).toBeNull();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("is off unless DIGEST_ENABLED=true", () => {
    config.server.isTest = false;
    config.digest.enabled = false;

    expect(startWeeklyDigestJob()).toBeNull();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("registers once with the configured expression, explicit timezone and no overlap", () => {
    config.server.isTest = false;
    Object.assign(config.digest, { enabled: true, cron: "0 9 * * 1", timezone: "UTC" });

    startWeeklyDigestJob();
    startWeeklyDigestJob(); // second call reuses the task

    expect(schedule).toHaveBeenCalledTimes(1);
    const [expression, handler, options] = schedule.mock.calls[0];
    expect(expression).toBe("0 9 * * 1");
    expect(typeof handler).toBe("function");
    expect(options).toEqual({ name: "weekly-digest", timezone: "UTC", noOverlap: true });
  });

  it("refuses an invalid DIGEST_CRON", () => {
    config.server.isTest = false;
    Object.assign(config.digest, { enabled: true, cron: "not a cron" });

    expect(startWeeklyDigestJob()).toBeNull();
    expect(schedule).not.toHaveBeenCalled();
  });
});
