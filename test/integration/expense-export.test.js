/**
 * GET /api/expenses/export — streamed, tenant-scoped CSV with safe escaping.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import mongoose from "mongoose";
import app from "../../src/app.js";
import Expense from "../../src/models/expense.js";
import { csvText } from "../../src/services/expenseExport.js";
import { authHeader, createCompanyWithAdmin, createMember, createExpense } from "../helpers/factories.js";

// Minimal RFC 4180 parser for assertions (handles quotes, "" and embedded newlines)
const parseCsv = (text) => {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\r" && text[i + 1] === "\n") { row.push(field); rows.push(row); row = []; field = ""; i++; }
    else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
};

const exportCsv = (user, query = "") =>
  request(app).get(`/api/expenses/export${query}`).set(authHeader(user)).buffer(true);

const HEADER = [
  "Date", "Description", "Category", "Department", "Amount", "Status", "Vendor", "Payment Method",
  "Submitted By", "Notes", "Approved At", "Paid At", "Rejection Reason", "Expense ID",
];

describe("Expense export (CSV)", () => {
  let a, member, b;
  const range = "?from=2026-03-01&to=2026-03-31T23:59:59.999Z";

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
    b = await createCompanyWithAdmin("Beta");
    const eve = await createMember(b.company);
    await createExpense(a.company, member, { amount: 12.5, description: "Taxi", date: new Date("2026-03-05T10:00:00Z") });
    await createExpense(a.company, member, { amount: 80, description: "Hotel", date: new Date("2026-03-20T10:00:00Z"), status: "approved" });
    await createExpense(a.company, member, { amount: 5, description: "February", date: new Date("2026-02-28T10:00:00Z") });
    await createExpense(b.company, eve, { amount: 999, description: "Beta secret", date: new Date("2026-03-10T10:00:00Z") });
  });

  it("returns a CSV attachment with a BOM, header row and only the caller's rows", async () => {
    const res = await exportCsv(a.admin, range);

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toMatch(/^attachment; filename="expenses-\d{8}-\d{6}\.csv"$/);
    expect(res.text.startsWith("﻿")).toBe(true);

    const [header, ...rows] = parseCsv(res.text.slice(1));
    expect(header).toEqual(HEADER);
    expect(rows.map((r) => r[1])).toEqual(["Taxi", "Hotel"]); // date order; February and Beta excluded
    expect(rows[0][0]).toBe("2026-03-05");
    expect(rows[0][4]).toBe("12.50");
    expect(res.text).not.toContain("Beta secret");
  });

  it("filters by date range and status", async () => {
    const approvedOnly = parseCsv((await exportCsv(a.admin, `${range}&status=approved`)).text.slice(1));
    const february = parseCsv((await exportCsv(a.admin, "?from=2026-02-01&to=2026-02-28T23:59:59Z")).text.slice(1));

    expect(approvedOnly.slice(1).map((r) => r[1])).toEqual(["Hotel"]);
    expect(february.slice(1).map((r) => r[1])).toEqual(["February"]);
  });

  it("defaults to the current month", async () => {
    await createExpense(a.company, member, { description: "This month" }); // dated a minute ago

    const rows = parseCsv((await exportCsv(a.admin)).text.slice(1)).slice(1);

    expect(rows.map((r) => r[1])).toEqual(["This month"]);
  });

  it("neutralizes formula injection and quotes commas, quotes and newlines", async () => {
    await createExpense(a.company, member, {
      date: new Date("2026-03-25T10:00:00Z"),
      description: '=HYPERLINK("http://evil.example","click")',
      vendor: "Acme, Inc.",
      notes: 'Line one\nsaid "hi"',
    });
    await Expense.collection.updateOne(
      { description: "Taxi" },
      { $set: { description: "+1 taxi", vendor: "-5 discount", notes: "@SUM(A1)" } },
    );

    const rows = parseCsv((await exportCsv(a.admin, range)).text.slice(1)).slice(1);
    const injected = rows.find((r) => r[1].includes("HYPERLINK"));
    const taxi = rows.find((r) => r[1].includes("taxi"));

    expect(injected[1]).toBe(`'=HYPERLINK("http://evil.example","click")`);
    expect(injected[6]).toBe("Acme, Inc.");
    expect(injected[9]).toBe('Line one\nsaid "hi"');
    expect(taxi[1]).toBe("'+1 taxi");
    expect(taxi[6]).toBe("'-5 discount");
    expect(taxi[9]).toBe("'@SUM(A1)");
  });

  it("csvText escapes edge cases", () => {
    expect(csvText(null)).toBe("");
    expect(csvText("plain")).toBe("plain");
    expect(csvText("a,b")).toBe('"a,b"');
    expect(csvText('say "x"')).toBe('"say ""x"""');
    expect(csvText(" padded ")).toBe('" padded "');
    expect(csvText("=1+1")).toBe("'=1+1");
    expect(csvText("\tcmd")).toBe("'\tcmd"); // prefixed; the tab is no longer at the edge, so no quotes needed
  });

  it("another company's admin only ever gets their own rows", async () => {
    const rows = parseCsv((await exportCsv(b.admin, range)).text.slice(1)).slice(1);

    expect(rows.map((r) => r[1])).toEqual(["Beta secret"]);
  });

  it("requires authentication", async () => {
    const res = await request(app).get(`/api/expenses/export${range}`);

    expect(res.status).toBe(401);
  });

  it.each([
    ["a range over 366 days", "?from=2025-01-01&to=2026-03-01", "to"],
    ["from after to", "?from=2026-03-10&to=2026-03-01", "from"],
    ["an unknown status", "?status=lost", "status"],
  ])("rejects %s with 400", async (_name, query, field) => {
    const res = await exportCsv(a.admin, query);

    expect(res.status).toBe(400);
    expect(res.body.errors[0].field).toBe(field);
  });

  it("answers format=pdf with 501 for now", async () => {
    const res = await exportCsv(a.admin, `${range}&format=pdf`);

    expect(res.status).toBe(501);
  });

  it("streams a large export (chunked, every row present)", async () => {
    const docs = Array.from({ length: 3000 }, (_, i) => ({
      companyId: a.company._id,
      userId: member._id,
      createdBy: "Bulk",
      amount: i + 1,
      category: "Travel",
      department: "Operations",
      description: `Bulk ${i}`,
      date: new Date(Date.UTC(2026, 2, 1 + (i % 28), 12)),
      status: "pending",
      receipts: [],
    }));
    await Expense.collection.insertMany(docs);

    const res = await exportCsv(a.admin, range);
    const rows = parseCsv(res.text.slice(1));

    expect(res.status).toBe(200);
    expect(res.headers["transfer-encoding"]).toBe("chunked");
    expect(res.headers["content-length"]).toBeUndefined();
    expect(rows.length).toBe(1 + 3000 + 2); // header + bulk + Taxi/Hotel
    expect(new Set(rows.slice(1).map((r) => r[13])).size).toBe(3002);
    expect(rows.slice(1).every((r) => mongoose.isValidObjectId(r[13]))).toBe(true);
  }, 60000);
});
