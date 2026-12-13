/**
 * Recurring expenses (src/services/recurringExpenses.js, src/utils/recurrence.js):
 * date math, copy/reset rules, stop conditions, idempotency, tenant scoping,
 * failure isolation, API surface and scheduler registration (node-cron mocked).
 */
import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import request from "supertest";

const schedule = jest.fn(() => ({ stop: jest.fn() }));
jest.unstable_mockModule("node-cron", () => ({
  default: { schedule, validate: (expr) => expr !== "not a cron" },
}));

const { default: app } = await import("../../src/app.js");
const { default: config } = await import("../../src/config/env.js");
const { default: Expense } = await import("../../src/models/expense.js");
const { occurrenceDate, addMonthsClamped } = await import("../../src/utils/recurrence.js");
const { runRecurringExpenses } = await import("../../src/services/recurringExpenses.js");
const { startRecurringExpensesJob, stopRecurringExpensesJob } = await import("../../src/jobs/recurringExpenses.js");
const { authHeader, createCompanyWithAdmin, createMember, createExpense } = await import("../helpers/factories.js");

const day = (iso) => new Date(iso).toISOString().slice(0, 10);
const copiesOf = (source) => Expense.find({ seriesId: source._id }).sort({ date: 1 });

describe("Recurrence date math", () => {
  it.each([
    ["2026-01-31T10:00:00Z", "monthly", 1, "2026-02-28"], // non-leap clamp
    ["2028-01-31T10:00:00Z", "monthly", 1, "2028-02-29"], // leap year
    ["2026-01-31T10:00:00Z", "monthly", 2, "2026-03-31"], // computed from the anchor: no drift
    ["2026-01-31T10:00:00Z", "monthly", 3, "2026-04-30"],
    ["2026-11-30T10:00:00Z", "quarterly", 1, "2027-02-28"],
    ["2028-02-29T10:00:00Z", "yearly", 1, "2029-02-28"],
    ["2028-02-29T10:00:00Z", "yearly", 4, "2032-02-29"],
    ["2026-12-28T10:00:00Z", "weekly", 1, "2027-01-04"],
    ["2026-12-31T10:00:00Z", "daily", 1, "2027-01-01"],
  ])("%s %s #%i → %s", (anchor, interval, n, expected) => {
    expect(day(occurrenceDate(new Date(anchor), interval, n))).toBe(expected);
  });

  it("keeps the time of day", () => {
    expect(addMonthsClamped(new Date("2026-01-31T10:30:00Z"), 1).toISOString()).toBe("2026-02-28T10:30:00.000Z");
  });
});

describe("Recurring expenses", () => {
  let a, member;

  beforeEach(async () => {
    await Expense.init();
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
  });

  const recurring = (overrides = {}, company = a.company, user = member) =>
    createExpense(company, user, {
      amount: 1200,
      category: "Rent",
      department: "Operations",
      description: "Office rent",
      vendor: "Landlord Ltd",
      notes: "Paid by transfer",
      paymentMethod: "Bank Transfer",
      date: new Date("2026-01-31T10:00:00Z"),
      isRecurring: true,
      recurrenceInterval: "monthly",
      ...overrides,
    });

  it("schedules the first copy when a recurring expense is created", async () => {
    const source = await recurring();

    expect(source.nextRunAt.toISOString()).toBe("2026-02-28T10:00:00.000Z");
    expect(source.occurrencesCreated).toBe(0);
  });

  it("creates exactly one due copy with copied and reset fields, and advances the source", async () => {
    const source = await recurring({ status: "approved", receiptUrl: "https://files.example/r.pdf", approvedBy: a.admin._id });

    const summary = await runRecurringExpenses({ now: new Date("2026-02-28T12:00:00Z") });

    expect(summary).toMatchObject({ processed: 1, created: 1, skipped: 0, ended: 0, failed: 0 });
    const [copy] = await copiesOf(source);
    expect(copy.date.toISOString()).toBe("2026-02-28T10:00:00.000Z");
    expect(copy).toMatchObject({
      amount: 1200,
      category: "Rent",
      department: "Operations",
      description: "Office rent",
      vendor: "Landlord Ltd",
      notes: "Paid by transfer",
      paymentMethod: "Bank Transfer",
      status: "pending",
      isRecurring: false,
      recurrenceInterval: null,
    });
    expect(copy.companyId.toString()).toBe(a.company._id.toString());
    expect(copy.userId.toString()).toBe(member._id.toString());
    expect(copy.receipts).toHaveLength(0);
    expect(copy.receiptUrl).toBeNull();
    expect(copy.approvedBy).toBeUndefined();

    const advanced = await Expense.findById(source._id);
    expect(advanced.nextRunAt.toISOString()).toBe("2026-03-31T10:00:00.000Z");
    expect(advanced.occurrencesCreated).toBe(1);
  });

  it("does nothing when nothing is due", async () => {
    const source = await recurring();

    const summary = await runRecurringExpenses({ now: new Date("2026-02-27T12:00:00Z") });

    expect(summary.processed).toBe(0);
    expect(await copiesOf(source)).toHaveLength(0);
  });

  it("is idempotent: a second run creates nothing more", async () => {
    const source = await recurring();
    const now = new Date("2026-02-28T12:00:00Z");

    await runRecurringExpenses({ now });
    const second = await runRecurringExpenses({ now });

    expect(second.processed).toBe(0);
    expect(await copiesOf(source)).toHaveLength(1);
  });

  it("concurrent runs never duplicate a copy", async () => {
    const source = await recurring();
    const now = new Date("2026-02-28T12:00:00Z");

    const results = await Promise.all([runRecurringExpenses({ now }), runRecurringExpenses({ now }), runRecurringExpenses({ now })]);

    expect(results.reduce((n, r) => n + r.created, 0)).toBe(1);
    expect(await copiesOf(source)).toHaveLength(1);
    expect((await Expense.findById(source._id)).occurrencesCreated).toBe(1);
  });

  it("repairs a half-finished run: an existing copy is detected and the source advanced", async () => {
    const source = await recurring();
    // Simulate a crash after the copy was inserted but before the source advanced
    await Expense.create({
      amount: 1200, category: "Rent", department: "Operations", description: "Office rent",
      companyId: a.company._id, userId: member._id, createdBy: "x",
      date: source.nextRunAt, seriesId: source._id,
    });

    const summary = await runRecurringExpenses({ now: new Date("2026-02-28T12:00:00Z") });

    expect(summary).toMatchObject({ created: 0, skipped: 1 });
    expect(await copiesOf(source)).toHaveLength(1);
    expect((await Expense.findById(source._id)).nextRunAt.toISOString()).toBe("2026-03-31T10:00:00.000Z");
  });

  it("catches up a backlog, one copy per occurrence, without drifting", async () => {
    const source = await recurring();

    await runRecurringExpenses({ now: new Date("2026-05-31T12:00:00Z") });

    expect((await copiesOf(source)).map((c) => day(c.date))).toEqual(["2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]);
    expect(day((await Expense.findById(source._id)).nextRunAt)).toBe("2026-06-30");
  });

  it("respects the per-run limit and continues on the next run", async () => {
    const source = await recurring();
    const now = new Date("2026-05-31T12:00:00Z");

    const first = await runRecurringExpenses({ now, limit: 2 });
    const second = await runRecurringExpenses({ now, limit: 2 });

    expect([first.created, second.created]).toEqual([2, 2]);
    expect(await copiesOf(source)).toHaveLength(4);
  });

  it("weekly and daily series advance correctly", async () => {
    const weekly = await recurring({ date: new Date("2026-12-14T09:00:00Z"), recurrenceInterval: "weekly" });
    const daily = await recurring({ date: new Date("2026-12-30T09:00:00Z"), recurrenceInterval: "daily" });

    await runRecurringExpenses({ now: new Date("2027-01-01T23:00:00Z") });

    expect((await copiesOf(weekly)).map((c) => day(c.date))).toEqual(["2026-12-21", "2026-12-28"]);
    expect((await copiesOf(daily)).map((c) => day(c.date))).toEqual(["2026-12-31", "2027-01-01"]);
  });

  describe("stop conditions", () => {
    it("ends at recurrenceEndDate", async () => {
      const source = await recurring({ recurrenceEndDate: new Date("2026-04-15T00:00:00Z") });

      const summary = await runRecurringExpenses({ now: new Date("2026-08-31T12:00:00Z") });

      expect((await copiesOf(source)).map((c) => day(c.date))).toEqual(["2026-02-28", "2026-03-31"]);
      expect(summary.created).toBe(2);
      const ended = await Expense.findById(source._id);
      expect(ended.isRecurring).toBe(false);
      expect(ended.nextRunAt).toBeNull();
    });

    it("ends when the source was rejected, without creating a copy", async () => {
      const source = await recurring({ status: "rejected" });

      const summary = await runRecurringExpenses({ now: new Date("2026-03-31T12:00:00Z") });

      expect(summary).toMatchObject({ created: 0, ended: 1 });
      expect(await copiesOf(source)).toHaveLength(0);
      expect((await Expense.findById(source._id)).isRecurring).toBe(false);
    });

    it("stops when the series is stopped via the API; existing copies stay", async () => {
      const source = await recurring();
      await runRecurringExpenses({ now: new Date("2026-02-28T12:00:00Z") });

      const res = await request(app).delete(`/api/expenses/${source._id}/recurrence`).set(authHeader(member));
      await runRecurringExpenses({ now: new Date("2026-06-30T12:00:00Z") });

      expect(res.status).toBe(200);
      expect(res.body.expense).toMatchObject({ isRecurring: false, nextRunAt: null });
      expect(await copiesOf(source)).toHaveLength(1);
    });
  });

  describe("tenant scoping", () => {
    let b, bMember;

    beforeEach(async () => {
      b = await createCompanyWithAdmin("Beta");
      bMember = await createMember(b.company);
    });

    it("copies always keep their source's company", async () => {
      const sa = await recurring();
      const sb = await recurring({}, b.company, bMember);

      await runRecurringExpenses({ now: new Date("2026-02-28T12:00:00Z") });

      expect((await copiesOf(sa))[0].companyId.toString()).toBe(a.company._id.toString());
      expect((await copiesOf(sb))[0].companyId.toString()).toBe(b.company._id.toString());
    });

    it("the manual trigger only processes the admin's own company", async () => {
      const sa = await recurring({ date: new Date(Date.now() - 40 * 24 * 3600 * 1000) });
      const sb = await recurring({ date: new Date(Date.now() - 40 * 24 * 3600 * 1000) }, b.company, bMember);

      const res = await request(app).post(`/api/companies/${a.company._id}/recurring-expenses/run`).set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({ created: 1, failed: 0 });
      expect(await copiesOf(sa)).toHaveLength(1);
      expect(await copiesOf(sb)).toHaveLength(0);
    });

    it("other companies can't trigger the run, stop a series, or list its copies", async () => {
      const source = await recurring();
      await runRecurringExpenses({ now: new Date("2026-02-28T12:00:00Z") });

      const trigger = await request(app).post(`/api/companies/${a.company._id}/recurring-expenses/run`).set(authHeader(b.admin));
      const stop = await request(app).delete(`/api/expenses/${source._id}/recurrence`).set(authHeader(b.admin));
      const list = await request(app).get(`/api/expenses?seriesId=${source._id}`).set(authHeader(b.admin));

      expect(trigger.status).toBe(403);
      expect(stop.status).toBe(404);
      expect(list.body.expenses).toEqual([]);
      expect((await Expense.findById(source._id)).isRecurring).toBe(true);
    });
  });

  it("one failing series doesn't stop the others and is retried later", async () => {
    const good = await recurring();
    const broken = await recurring({ description: "Broken" });
    // An invalid stored value makes the copy fail validation
    await Expense.collection.updateOne({ _id: broken._id }, { $set: { category: "Yachts" } });

    const summary = await runRecurringExpenses({ now: new Date("2026-02-28T12:00:00Z") });

    expect(summary).toMatchObject({ created: 1, failed: 1 });
    expect(await copiesOf(good)).toHaveLength(1);
    expect(await copiesOf(broken)).toHaveLength(0);
    expect((await Expense.findById(broken._id)).nextRunAt.toISOString()).toBe("2026-02-28T10:00:00.000Z");
  });

  describe("API", () => {
    it("creates a recurring expense through POST /api/expenses", async () => {
      const res = await request(app)
        .post("/api/expenses")
        .set(authHeader(member))
        .send({
          amount: 99, category: "Software", department: "Technology", description: "SaaS plan",
          date: "2026-01-15T00:00:00Z", isRecurring: true, recurrenceInterval: "monthly",
        });

      expect(res.status).toBe(201);
      expect(res.body.expense).toMatchObject({ isRecurring: true, recurrenceInterval: "monthly", occurrencesCreated: 0 });
      expect(day(res.body.expense.nextRunAt)).toBe("2026-02-15");
    });

    it("requires an interval for a recurring expense", async () => {
      const res = await request(app)
        .post("/api/expenses")
        .set(authHeader(member))
        .send({ amount: 99, category: "Software", department: "Technology", description: "SaaS", isRecurring: true });

      expect(res.status).toBe(400);
      expect(res.body.errors[0].field).toBe("recurrenceInterval");
    });

    it("lists a series' copies with ?seriesId=", async () => {
      const source = await recurring();
      await runRecurringExpenses({ now: new Date("2026-03-31T12:00:00Z") });

      const res = await request(app).get(`/api/expenses?seriesId=${source._id}`).set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.expenses.map((e) => day(e.date))).toEqual(["2026-03-31", "2026-02-28"]);
      expect(res.body.expenses[0].seriesId).toBe(source._id.toString());
    });
  });
});

describe("Recurring scheduler registration", () => {
  const original = { isTest: config.server.isTest, recurring: { ...config.recurring } };

  afterEach(async () => {
    await stopRecurringExpensesJob();
    config.server.isTest = original.isTest;
    Object.assign(config.recurring, original.recurring);
    schedule.mockClear();
  });

  it("is never started in the test environment", () => {
    config.recurring.enabled = true;

    expect(startRecurringExpensesJob()).toBeNull();
    expect(schedule).not.toHaveBeenCalled();
  });

  it("is off unless RECURRING_ENABLED=true", () => {
    config.server.isTest = false;
    config.recurring.enabled = false;

    expect(startRecurringExpensesJob()).toBeNull();
  });

  it("registers daily with an explicit timezone and no overlap", () => {
    config.server.isTest = false;
    Object.assign(config.recurring, { enabled: true, cron: "15 2 * * *", timezone: "UTC" });

    startRecurringExpensesJob();
    startRecurringExpensesJob();

    expect(schedule).toHaveBeenCalledTimes(1);
    const [expression, , options] = schedule.mock.calls[0];
    expect(expression).toBe("15 2 * * *");
    expect(options).toEqual({ name: "recurring-expenses", timezone: "UTC", noOverlap: true });
  });
});
