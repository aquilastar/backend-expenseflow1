// Checks the shape of your SMTP settings WITHOUT printing the password.
// Usage: node scripts/checkSmtp.js
const before = { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS };
await import("dotenv").then((d) => d.config());

const user = process.env.SMTP_USER || "";
const pass = process.env.SMTP_PASS || "";

if (before.user || before.pass) {
  console.log("⚠️  SMTP_USER/SMTP_PASS are also set in Windows itself — those override your .env!");
}
console.log("SMTP_USER:", user ? user.replace(/^(.{3}).*(@.*)$/, "$1***$2") : "(empty)");
console.log("  ends with @gmail.com:", /@gmail\.com$/i.test(user));
console.log("  has spaces or quotes:", /[\s"']/.test(user));
console.log("SMTP_PASS length:", pass.length, "(should be 16)");
console.log("  has spaces:", /\s/.test(pass));
console.log("  has quotes:", /["']/.test(pass));
console.log("  only letters:", /^[a-z]+$/i.test(pass));
