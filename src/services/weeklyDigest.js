// backend/src/services/weeklyDigest.js
//
// Weekly digest send logic — independent of any scheduler (called by the cron
// job in src/jobs/weeklyDigest.js and by the admin manual trigger).
//
// - Covers the previous ISO week (Monday 00:00 → Sunday 23:59:59.999, UTC).
// - Tenant-scoped: stats and recipients are computed per company.
// - One email per recipient (never several addresses in one message).
// - Idempotent: each email is claimed first in DigestRun under the unique key
//   digest:<companyId>:<userId>:<isoWeek>; an existing claim means "skip".
//   A failed send releases its claim so a later run can retry it.
import mongoose from "mongoose";
import Company from "../models/company.js";
import User from "../models/user.js";
import Expense from "../models/expense.js";
import DigestRun from "../models/digestRun.js";
import { sendWeeklyDigestEmail } from "../utils/emailService.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** ISO-8601 week of a date, e.g. "2026-W49" (UTC). */
export const isoWeekKey = (date) => {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7; // Monday = 1 … Sunday = 7
  d.setUTCDate(d.getUTCDate() + 4 - day); // the Thursday of this week decides the year
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
};

/** The full ISO week before `now`: { week, weekStart, weekEnd } in UTC. */
export const previousWeek = (now = new Date()) => {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dayOfWeek = new Date(today).getUTCDay() || 7;
  const thisMonday = today - (dayOfWeek - 1) * DAY_MS;
  const weekStart = new Date(thisMonday - 7 * DAY_MS);
  const weekEnd = new Date(thisMonday - 1);
  return { week: isoWeekKey(weekStart), weekStart, weekEnd };
};

/**
 * Company-wide figures for the template: expenses dated in the week, rejected
 * ones excluded; pendingCount = everything currently awaiting approval.
 */
export const companyDigestStats = async (companyId, weekStart, weekEnd) => {
  const id = new mongoose.Types.ObjectId(String(companyId));
  const [byCategory, pendingCount] = await Promise.all([
    Expense.aggregate([
      { $match: { companyId: id, date: { $gte: weekStart, $lte: weekEnd }, status: { $ne: "rejected" } } },
      { $group: { _id: "$category", amount: { $sum: "$amount" }, count: { $sum: 1 } } },
      { $sort: { amount: -1, _id: 1 } },
    ]),
    Expense.countDocuments({ companyId: id, status: "pending" }),
  ]);

  return {
    weekStart,
    weekEnd,
    totalSpent: Math.round(byCategory.reduce((sum, c) => sum + c.amount, 0) * 100) / 100,
    expenseCount: byCategory.reduce((sum, c) => sum + c.count, 0),
    topCategory: byCategory[0]?._id || "—",
    pendingCount,
  };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Send the digest for the week before `now`.
 * @param {Object} [options]
 * @param {Date}   [options.now]          reference time (default: now)
 * @param {string} [options.companyId]    only this company (manual trigger)
 * @param {number} [options.sendDelayMs]  pause between emails (SMTP rate limits)
 * @returns {Promise<{week, companies, attempted, sent, failed, skipped}>}
 */
export const runWeeklyDigest = async ({ now = new Date(), companyId, sendDelayMs = 0 } = {}) => {
  const { week, weekStart, weekEnd } = previousWeek(now);
  const summary = { week, companies: 0, attempted: 0, sent: 0, failed: 0, skipped: 0 };

  const companies = await Company.find(
    // Soft-deleted companies get no digest
    companyId ? { _id: companyId, isActive: true, deletedAt: null } : { isActive: true, deletedAt: null },
    { _id: 1 },
  ).lean();

  for (const { _id: cid } of companies) {
    summary.companies += 1;
    try {
      const recipients = await User.find(
        { companyId: cid, isActive: true },
        { firstName: 1, email: 1, companyId: 1 },
      );
      if (recipients.length === 0) continue;

      const stats = await companyDigestStats(cid, weekStart, weekEnd);

      for (const user of recipients) {
        const key = `digest:${cid}:${user._id}:${week}`;

        // Claim first: a duplicate key means this digest was already sent (or is being sent)
        try {
          await DigestRun.create({ key, companyId: cid, userId: user._id, week });
        } catch (error) {
          if (error.code === 11000) {
            summary.skipped += 1;
            continue;
          }
          throw error;
        }

        summary.attempted += 1;
        let result;
        try {
          result = await sendWeeklyDigestEmail(user, stats);
        } catch (error) {
          result = { success: false, error: error.message };
        }

        if (result?.success) {
          summary.sent += 1;
          await DigestRun.updateOne({ key }, { $set: { sentAt: new Date() } });
        } else {
          summary.failed += 1;
          await DigestRun.deleteOne({ key }); // release, so a later run retries
          console.warn(`⚠️  Weekly digest not sent (user ${user._id}): ${result?.error || result?.message || "unknown error"}`);
        }

        if (sendDelayMs > 0) await sleep(sendDelayMs);
      }
    } catch (error) {
      console.error(`❌ Weekly digest failed for company ${cid}:`, error.message);
    }
  }

  console.log(
    `📊 Weekly digest ${week}: companies=${summary.companies} attempted=${summary.attempted} ` +
      `sent=${summary.sent} failed=${summary.failed} skipped=${summary.skipped}`,
  );
  return summary;
};
