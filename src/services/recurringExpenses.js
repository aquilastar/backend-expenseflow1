// backend/src/services/recurringExpenses.js
//
// Recurring expenses — single source of truth, called by the scheduled job
// (src/jobs/recurringExpenses.js) and the admin manual trigger.
//
// Rules
//   which recur   expenses with isRecurring: true and a recurrenceInterval
//                 (the "source"); the series is anchored at the source's `date`
//   when          a copy is due when nextRunAt <= now; its date is that
//                 occurrence date (occurrence n = anchor + n intervals, see
//                 src/utils/recurrence.js). A backlog is caught up one
//                 occurrence at a time, up to `limit` copies per run.
//   copied        amount, category, department, description, vendor,
//                 paymentMethod, notes, companyId, userId (submitter), createdBy
//   reset / new   status "pending" (each period is approved on its own);
//                 no receipts, receiptUrl or attachments (they belong to the
//                 original period); no approval/payment/rejection fields;
//                 isRecurring false; seriesId = source _id; date = occurrence
//   stops when    the next occurrence would fall after recurrenceEndDate, the
//                 series is stopped (DELETE /api/expenses/:id/recurrence), the
//                 source is rejected, or the source is deleted.
//                 Ending/stopping sets isRecurring false and nextRunAt null.
//   tenants       copies always keep the source's companyId
//
// Idempotency: the copy is inserted first under the unique index
// { seriesId, date }; a duplicate-key error means it already exists. The
// source then advances with a conditional update (only if nextRunAt still
// equals the occurrence just handled), so concurrent runs, retries and several
// app instances can neither duplicate copies nor double-advance a series.
import mongoose from "mongoose";
import Expense from "../models/expense.js";
import Company from "../models/company.js";
import { occurrenceDate } from "../utils/recurrence.js";

const COPIED_FIELDS = [
  "amount",
  "category",
  "department",
  "description",
  "vendor",
  "paymentMethod",
  "notes",
  "companyId",
  "userId",
  "createdBy",
];

/** Due active series (oldest first), optionally for one company. */
const findDue = (now, companyId, limit, deletedCompanyIds) =>
  Expense.find({
    isRecurring: true,
    nextRunAt: mongoose.trusted({ $lte: now }),
    // Soft-deleted companies are skipped
    companyId: companyId || mongoose.trusted({ $nin: deletedCompanyIds }),
  })
    .sort({ nextRunAt: 1 })
    .limit(limit);

const endSeries = (source, occurrence) =>
  Expense.updateOne(
    { _id: source._id, nextRunAt: occurrence },
    { $set: { isRecurring: false, nextRunAt: null } },
  );

/**
 * Handle the due occurrence of one source expense.
 * @returns {"created"|"exists"|"ended"}
 */
export const createNextOccurrence = async (source) => {
  const occurrence = source.nextRunAt;

  // Stop conditions that don't create a copy
  if (source.status === "rejected" || (source.recurrenceEndDate && occurrence > source.recurrenceEndDate)) {
    await endSeries(source, occurrence);
    return "ended";
  }

  let result = "created";
  try {
    // Through the model, so schema validation and defaults apply as for any expense
    await Expense.create({
      ...Object.fromEntries(COPIED_FIELDS.map((f) => [f, source[f]])),
      date: occurrence,
      status: "pending",
      seriesId: source._id,
      isRecurring: false,
    });
  } catch (error) {
    if (error.code !== 11000) throw error; // anything but "already created" is a real failure
    result = "exists";
  }

  // Advance only if nobody else advanced this series past `occurrence` already
  const count = (source.occurrencesCreated || 0) + 1;
  const next = occurrenceDate(source.date, source.recurrenceInterval, count + 1);
  const ends = source.recurrenceEndDate && next > source.recurrenceEndDate;
  await Expense.updateOne(
    { _id: source._id, isRecurring: true, nextRunAt: occurrence },
    ends
      ? { $set: { isRecurring: false, nextRunAt: null, occurrencesCreated: count } }
      : { $set: { nextRunAt: next, occurrencesCreated: count } },
  );

  return result;
};

/**
 * Create every due copy (up to `limit`).
 * @param {Object} [options]
 * @param {Date}   [options.now]
 * @param {string} [options.companyId]  only this company (manual trigger)
 * @param {number} [options.limit]      max copies handled per run (default 500)
 * @returns {Promise<{processed, created, skipped, ended, failed}>}
 */
export const runRecurringExpenses = async ({ now = new Date(), companyId, limit = 500 } = {}) => {
  const summary = { processed: 0, created: 0, skipped: 0, ended: 0, failed: 0 };
  const failedIds = new Set();

  const deletedCompanyIds = await Company.find({ deletedAt: mongoose.trusted({ $ne: null }) }).distinct("_id");
  if (companyId && deletedCompanyIds.some((id) => id.toString() === String(companyId))) return summary;

  // Repeat so a backlog (job down for a while) catches up within the limit
  while (summary.processed < limit) {
    const due = (await findDue(now, companyId, limit - summary.processed, deletedCompanyIds)).filter(
      (e) => !failedIds.has(e._id.toString()),
    );
    if (due.length === 0) break;

    for (const source of due) {
      summary.processed += 1;
      try {
        const outcome = await createNextOccurrence(source);
        if (outcome === "created") summary.created += 1;
        else if (outcome === "exists") summary.skipped += 1;
        else summary.ended += 1;
      } catch (error) {
        // Leave the series as it is (retried next run) and carry on with the rest
        summary.failed += 1;
        failedIds.add(source._id.toString());
        console.error(`❌ Recurring expense ${source._id} not generated:`, error.message);
      }
    }
  }

  console.log(
    `🔁 Recurring expenses: processed=${summary.processed} created=${summary.created} ` +
      `skipped=${summary.skipped} ended=${summary.ended} failed=${summary.failed}`,
  );
  return summary;
};
