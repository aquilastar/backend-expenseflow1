/**
 * Rolling budget periods (derived on read, UTC): a monthly budget only counts
 * the calendar month containing "now"; quarterly/yearly likewise; custom keeps
 * its startDate–endDate range.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import app from "../../src/app.js";
import Budget, { periodWindow } from "../../src/models/budget.js";
import { authHeader, createCompanyWithAdmin, createMember, createBudget, createExpense } from "../helpers/factories.js";

const utc = (iso) => new Date(iso);
const spendingAt = async (budget, iso) => {
  const fresh = await Budget.findById(budget._id);
  await Budget.attachSpending(fresh, { now: utc(iso) });
  return fresh.currentSpending;
};

describe("Budget periods", () => {
  let a, member;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
    const approved = (amount, date, extra = {}) =>
      createExpense(a.company, member, { amount, date: utc(date), status: "approved", category: "Travel", ...extra });

    await approved(100, "2026-02-15T12:00:00.000Z");
    await approved(10, "2026-03-01T00:00:00.000Z"); // first instant of March
    await approved(20, "2026-03-31T23:59:59.999Z"); // last instant of March
    await approved(40, "2026-04-01T00:00:00.000Z"); // first instant of April
    await approved(999, "2026-03-10T12:00:00.000Z", { status: "pending" }); // never counts
  });

  const monthly = (extra = {}) =>
    createBudget(a.company, a.admin, { category: "Travel", amount: 1000, period: "monthly", startDate: utc("2026-01-01T00:00:00Z"), ...extra });

  it("counts only the current calendar month, boundaries included", async () => {
    const budget = await monthly();

    expect(await spendingAt(budget, "2026-03-15T12:00:00Z")).toBe(30); // 10 + 20
  });

  it("resets at the start of a new month; last month's expenses don't count", async () => {
    const budget = await monthly();

    expect(await spendingAt(budget, "2026-04-01T00:00:00Z")).toBe(40);
    expect(await spendingAt(budget, "2026-05-02T09:00:00Z")).toBe(0);
  });

  it("status follows the current period, not the running total", async () => {
    const budget = await monthly({ amount: 50 });
    const feb = await Budget.findById(budget._id);
    await Budget.attachSpending(feb, { now: utc("2026-02-20T00:00:00Z") });
    const may = await Budget.findById(budget._id);
    await Budget.attachSpending(may, { now: utc("2026-05-20T00:00:00Z") });

    expect([feb.currentSpending, feb.status]).toEqual([100, "exceeded"]);
    expect([may.currentSpending, may.status]).toEqual([0, "on_track"]);
  });

  it("quarterly and yearly use calendar quarters and years", async () => {
    const quarterly = await monthly({ period: "quarterly" });
    const yearly = await monthly({ period: "yearly" });

    expect(await spendingAt(quarterly, "2026-03-15T00:00:00Z")).toBe(130); // Jan–Mar
    expect(await spendingAt(quarterly, "2026-04-15T00:00:00Z")).toBe(40); // Apr–Jun
    expect(await spendingAt(yearly, "2026-12-31T00:00:00Z")).toBe(170);
  });

  it("custom budgets keep their startDate–endDate range (inclusive)", async () => {
    const custom = await monthly({
      period: "custom",
      startDate: utc("2026-02-01T00:00:00Z"),
      endDate: utc("2026-03-31T23:59:59.999Z"),
    });

    expect(await spendingAt(custom, "2026-06-01T00:00:00Z")).toBe(130);
  });

  it("clips the period to the budget's own startDate", async () => {
    const budget = await monthly({ startDate: utc("2026-03-20T00:00:00Z") });

    expect(await spendingAt(budget, "2026-03-25T00:00:00Z")).toBe(20); // the Mar 1 expense is before the start
    expect(await spendingAt(budget, "2026-02-25T00:00:00Z")).toBe(0); // not started yet
  });

  it("periodWindow returns calendar boundaries with an exclusive end", () => {
    const w = periodWindow({ period: "monthly", startDate: utc("2020-01-01T00:00:00Z") }, utc("2028-02-10T00:00:00Z"));

    expect(w.start.toISOString()).toBe("2028-02-01T00:00:00.000Z");
    expect(w.end.toISOString()).toBe("2028-03-01T00:00:00.000Z"); // leap February
  });

  it("never counts another company's expenses", async () => {
    const budget = await monthly();
    const b = await createCompanyWithAdmin("Beta");
    const eve = await createMember(b.company);
    await createExpense(b.company, eve, { amount: 5000, date: utc("2026-03-10T00:00:00Z"), status: "approved", category: "Travel" });

    expect(await spendingAt(budget, "2026-03-15T00:00:00Z")).toBe(30);
  });

  it("exposes the current period in budget responses", async () => {
    const budget = await createBudget(a.company, a.admin, { category: "Software", amount: 100, startDate: utc("2026-01-01T00:00:00Z") });

    const res = await request(app).get(`/api/budgets/${budget._id}`).set(authHeader(a.admin));

    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    expect(res.status).toBe(200);
    expect(res.body.budget.currentPeriod).toEqual({
      type: "monthly",
      start: monthStart.toISOString(),
      end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString(),
    });
  });
});
