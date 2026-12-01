// Quick check that email sending still works (e.g. after upgrading nodemailer).
// Usage:  node scripts/testEmail.js your-own-email@example.com
import transporter from "../src/utils/email.js";

const to = process.argv[2];
if (!to) {
  console.error("Usage: node scripts/testEmail.js your-own-email@example.com");
  process.exit(1);
}

try {
  await transporter.verify();
  console.log("✅ Connected to SMTP server and logged in");

  const info = await transporter.sendMail({
    from: `"${process.env.APP_NAME || "ExpenseFlow"}" <${process.env.SMTP_USER}>`,
    to,
    subject: "ExpenseFlow test email",
    text: "If you can read this, email sending works.",
    html: "<p>If you can read this, <b>email sending works</b>.</p>",
  });

  console.log("✅ Email sent. Message ID:", info.messageId);
  console.log("   Check the inbox (and spam folder) of", to);
} catch (err) {
  console.error("❌ Email test failed:", err.message);
  process.exitCode = 1;
} finally {
  transporter.close();
}
