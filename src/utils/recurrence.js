// backend/src/utils/recurrence.js
//
// Date arithmetic for recurring expenses (UTC; no date library in the project).
//
// Occurrence n of a series is always computed from the ANCHOR (the source
// expense's date), never by stepping from the previous occurrence — so a
// monthly series starting Jan 31 goes Feb 28 → Mar 31 → Apr 30, not
// Feb 28 → Mar 28 → Apr 28.
//
//   interval   occurrence n
//   ---------  -----------------------------------------------------------
//   daily      anchor + n days
//   weekly     anchor + 7n days
//   monthly    same day-of-month n months later, clamped to the month's length
//   quarterly  as monthly, 3n months
//   yearly     as monthly, 12n months (Feb 29 → Feb 28 in non-leap years)

export const RECURRENCE_INTERVALS = ["daily", "weekly", "monthly", "quarterly", "yearly"];

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = { monthly: 1, quarterly: 3, yearly: 12 };

const daysInMonth = (year, monthIndex) => new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

/** `date` moved by `months`, day-of-month clamped; time of day kept. */
export const addMonthsClamped = (date, months) => {
  const total = date.getUTCMonth() + months;
  const year = date.getUTCFullYear() + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12;
  const day = Math.min(date.getUTCDate(), daysInMonth(year, month));
  return new Date(
    Date.UTC(year, month, day, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()),
  );
};

/** Date of occurrence `n` (n ≥ 1) of a series anchored at `anchor`. */
export const occurrenceDate = (anchor, interval, n) => {
  const start = new Date(anchor);
  if (interval === "daily") return new Date(start.getTime() + n * DAY_MS);
  if (interval === "weekly") return new Date(start.getTime() + 7 * n * DAY_MS);
  if (MONTHS[interval]) return addMonthsClamped(start, MONTHS[interval] * n);
  throw new Error(`Unknown recurrence interval: ${interval}`);
};
