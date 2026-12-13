// backend/src/jobs/weeklyDigest.js
//
// In-process schedule (node-cron) for the weekly digest. Registered once from
// server.js at startup — never at import time, never in tests.
//
// Safe with several app instances: every instance fires, but each email is
// claimed under a unique key in DigestRun first, so each recipient gets one.
// Schedules live in memory: a restart simply re-registers the job.
import cron from "node-cron";
import config from "../config/env.js";
import { runWeeklyDigest } from "../services/weeklyDigest.js";

let task = null;

/**
 * Start the weekly digest schedule. Returns the task, or null when not started
 * (test environment, DIGEST_ENABLED not "true", or an invalid DIGEST_CRON).
 */
export const startWeeklyDigestJob = () => {
  if (config.server.isTest) return null;

  const { enabled, cron: expression, timezone, sendDelayMs } = config.digest;
  if (!enabled) {
    console.log("📭 Weekly digest disabled (set DIGEST_ENABLED=true to enable)");
    return null;
  }
  if (!cron.validate(expression)) {
    console.error(`❌ Weekly digest not scheduled: invalid DIGEST_CRON "${expression}"`);
    return null;
  }
  if (task) return task;

  task = cron.schedule(
    expression,
    async () => {
      try {
        await runWeeklyDigest({ sendDelayMs });
      } catch (error) {
        console.error("❌ Weekly digest run failed:", error.message);
      }
    },
    // noOverlap: a slow run is never stacked with the next one
    { name: "weekly-digest", timezone, noOverlap: true },
  );

  console.log(`📬 Weekly digest scheduled: "${expression}" (${timezone})`);
  return task;
};

export const stopWeeklyDigestJob = async () => {
  if (task) {
    await task.stop();
    task = null;
  }
};
