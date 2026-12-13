// backend/src/jobs/recurringExpenses.js
//
// In-process schedule (node-cron) for recurring expenses — same pattern as
// src/jobs/weeklyDigest.js: registered once from server.js, never in tests,
// explicit timezone, no overlapping runs. Safe with several app instances
// because copies are deduplicated by a unique index (see the service).
import cron from "node-cron";
import config from "../config/env.js";
import { runRecurringExpenses } from "../services/recurringExpenses.js";

let task = null;

/**
 * Start the recurring-expenses schedule. Returns the task, or null when not
 * started (test environment, RECURRING_ENABLED not "true", invalid RECURRING_CRON).
 */
export const startRecurringExpensesJob = () => {
  if (config.server.isTest) return null;

  const { enabled, cron: expression, timezone, batchLimit } = config.recurring;
  if (!enabled) {
    console.log("🔁 Recurring expenses job disabled (set RECURRING_ENABLED=true to enable)");
    return null;
  }
  if (!cron.validate(expression)) {
    console.error(`❌ Recurring expenses not scheduled: invalid RECURRING_CRON "${expression}"`);
    return null;
  }
  if (task) return task;

  task = cron.schedule(
    expression,
    async () => {
      try {
        await runRecurringExpenses({ limit: batchLimit });
      } catch (error) {
        console.error("❌ Recurring expenses run failed:", error.message);
      }
    },
    { name: "recurring-expenses", timezone, noOverlap: true },
  );

  console.log(`🔁 Recurring expenses scheduled: "${expression}" (${timezone})`);
  return task;
};

export const stopRecurringExpensesJob = async () => {
  if (task) {
    await task.stop();
    task = null;
  }
};
