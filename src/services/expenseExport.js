// backend/src/services/expenseExport.js
//
// CSV export of a company's expenses, streamed row by row from a MongoDB
// cursor to the response (never loaded into memory as a whole).
//
// CSV rules:
// - UTF-8 with a byte-order mark, so Excel opens accents/currency symbols correctly
// - RFC 4180 quoting: fields containing , " CR or LF (or edge spaces) are wrapped
//   in quotes, inner quotes doubled
// - Spreadsheet formula injection: text starting with = + - @ TAB or CR is
//   prefixed with ' so Excel/Sheets show it as text instead of running it
//   (numbers in the Amount column are written as plain numbers)
// - Fixed column order (EXPORT_COLUMNS)
import mongoose from "mongoose";
import { once } from "events";
import Expense from "../models/expense.js";

export const MAX_EXPORT_ROWS = 50000;

const FORMULA_START = /^[=+\-@\t\r]/;

/** One text cell, escaped for CSV and neutralized against formula injection. */
export const csvText = (value) => {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text) || /^\s|\s$/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
};

const csvDate = (value) => (value ? new Date(value).toISOString().slice(0, 10) : "");
const csvAmount = (value) => (typeof value === "number" ? value.toFixed(2) : "");

export const EXPORT_COLUMNS = [
  ["Date", (e) => csvDate(e.date)],
  ["Description", (e) => csvText(e.description)],
  ["Category", (e) => csvText(e.category)],
  ["Department", (e) => csvText(e.department)],
  ["Amount", (e) => csvAmount(e.amount)],
  ["Status", (e) => csvText(e.status)],
  ["Vendor", (e) => csvText(e.vendor)],
  ["Payment Method", (e) => csvText(e.paymentMethod)],
  ["Submitted By", (e) => csvText(e.createdBy)],
  ["Notes", (e) => csvText(e.notes)],
  ["Approved At", (e) => csvDate(e.approvedAt)],
  ["Paid At", (e) => csvDate(e.paidAt)],
  ["Rejection Reason", (e) => csvText(e.rejectionReason)],
  ["Expense ID", (e) => String(e._id)],
];

/** Mongo filter for an export — always scoped to the caller's company. */
export const exportFilter = ({ companyId, from, to, status, category }) => ({
  companyId: new mongoose.Types.ObjectId(String(companyId)),
  date: mongoose.trusted({ $gte: from, $lte: to }),
  ...(status && { status }),
  ...(category && { category }),
});

/**
 * Stream the CSV into `res` (headers must already be set).
 * Respects backpressure and stops if the client disconnects.
 * @returns {Promise<number>} rows written
 */
export const streamExpensesCsv = async (res, filter) => {
  let closed = false;
  res.on("close", () => {
    closed = true;
  });

  res.write("﻿" + EXPORT_COLUMNS.map(([header]) => header).join(",") + "\r\n");

  const projection = Object.fromEntries(
    ["date", "description", "category", "department", "amount", "status", "vendor", "paymentMethod",
      "createdBy", "notes", "approvedAt", "paidAt", "rejectionReason"].map((f) => [f, 1]),
  );
  const cursor = Expense.find(filter, projection).sort({ date: 1, _id: 1 }).lean().cursor({ batchSize: 500 });

  let rows = 0;
  try {
    for await (const expense of cursor) {
      if (closed) break;
      const line = EXPORT_COLUMNS.map(([, cell]) => cell(expense)).join(",") + "\r\n";
      if (!res.write(line)) await once(res, "drain");
      rows += 1;
    }
  } finally {
    await cursor.close();
  }

  res.end();
  return rows;
};
