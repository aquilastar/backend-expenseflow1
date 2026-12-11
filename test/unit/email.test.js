/**
 * Email safety: user content is escaped in HTML and carried as plain text,
 * headers can't be injected, the sender is fixed. Sends through nodemailer v10's
 * stream transport (no network).
 */
import { describe, it, expect, beforeAll } from "@jest/globals";
import nodemailer from "nodemailer";
import { buildMailOptions } from "../../src/utils/email.js";
import {
  expenseApprovedEmail,
  expenseRejectedEmail,
  budgetAlertEmail,
  invitationEmail,
} from "../../src/utils/emailTemplates.js";

const XSS = '<img src=x onerror="alert(1)"><script>steal()</script>';

const expense = { amount: 120, category: "Travel", description: XSS, date: new Date("2026-03-01") };

describe("Email templates escape user content", () => {
  it.each([
    ["approved", () => expenseApprovedEmail(expense, { firstName: XSS, lastName: "<b>Boss</b>" })],
    ["rejected", () => expenseRejectedEmail(expense, `Missing receipt ${XSS}`)],
    ["budget alert", () => budgetAlertEmail({ category: XSS, amount: 100, currentSpending: 90 }, 90, "warning")],
    ["invitation", () => invitationEmail({ inviterName: XSS, token: "abc123" }, `<a href="https://evil.example">Acme</a>`)],
  ])("%s: no raw tags in the HTML, readable plain-text part", (_name, render) => {
    const { html, text, subject } = render();

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain('<a href="https://evil.example">');
    expect(html).toContain("&lt;script&gt;");

    expect(typeof text).toBe("string");
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/<(table|div|p|strong|center)\b/); // no template markup
    expect(typeof subject).toBe("string");
  });

  it("puts the rejection reason in the plain-text part as typed", () => {
    const { text } = expenseRejectedEmail(expense, "Over the meal limit");

    expect(text).toContain("Rejection reason: Over the meal limit");
  });

  it("URL-encodes the invitation token in links", () => {
    const { html, text } = invitationEmail({ inviterName: "Ann", token: 'a"b c' }, "Acme");

    expect(html).toContain("token=a%22b%20c");
    expect(html).not.toContain('token=a"b');
    expect(text).toContain("token=a%22b%20c");
  });
});

describe("buildMailOptions", () => {
  beforeAll(() => {
    process.env.SMTP_USER = "noreply@expenseflow.example";
    process.env.APP_NAME = "ExpenseFlow";
  });

  it("strips CR/LF from the subject (no header injection)", () => {
    const built = buildMailOptions({
      to: "user@example.com",
      subject: "Expense approved\r\nBcc: attacker@example.com",
      html: "<p>x</p>",
      text: "x",
    });

    expect(built.ok).toBe(true);
    expect(built.message.subject).toBe("Expense approved Bcc: attacker@example.com");
    expect(built.message.subject).not.toMatch(/[\r\n]/);
  });

  it("refuses a recipient carrying an injected header", () => {
    const built = buildMailOptions({ to: "user@example.com\r\nBcc: attacker@example.com", subject: "s" });

    expect(built).toEqual({ ok: false, error: "Invalid email address" });
  });

  it("always sends from the fixed system address, ignoring caller-supplied from/replyTo", () => {
    const built = buildMailOptions({
      to: "user@example.com",
      subject: "s",
      from: "ceo@victim.example",
      replyTo: "attacker@example.com",
      headers: { Bcc: "attacker@example.com" },
    });

    expect(built.message.from).toBe('"ExpenseFlow" <noreply@expenseflow.example>');
    expect(built.message).not.toHaveProperty("replyTo");
    expect(built.message).not.toHaveProperty("headers");
  });

  it("produces a message nodemailer v10 sends with text and HTML parts and no injected headers", async () => {
    const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
    const { html, text, subject } = expenseRejectedEmail(expense, `Reason\r\nBcc: attacker@example.com`);
    const built = buildMailOptions({ to: "user@example.com", subject: `${subject}\r\nBcc: attacker@example.com`, html, text });

    const info = await transport.sendMail(built.message);
    const raw = info.message.toString();
    // Only the header block matters: user text may legitimately mention "Bcc:" in the body
    const headers = raw.split("\n\n")[0];

    expect(headers).toMatch(/^From: ExpenseFlow <noreply@expenseflow\.example>$/m);
    expect(headers).not.toMatch(/^Bcc:/m);
    expect(headers.match(/^To:/gm)).toHaveLength(1);
    expect(raw).toContain("Content-Type: text/plain");
    expect(raw).toContain("Content-Type: text/html");
    expect(info.envelope.to).toEqual(["user@example.com"]);
  });
});
