import nodemailer from "nodemailer";
import dotenv from "dotenv";

dotenv.config();

// Email configuration
let isEmailConfigured = false;

// Create email transporter
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "smtp.gmail.com",
  port: parseInt(process.env.SMTP_PORT) || 587,
  secure: false, // true for 465, false for other ports
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// Verify email configuration on startup
if (process.env.SMTP_USER && process.env.SMTP_PASS) {
  transporter
    .verify()
    .then(() => {
      console.log("✅ Email service ready");
      isEmailConfigured = true;
    })
    .catch((error) => {
      console.warn("⚠️ Email verification failed:", error.message);
      console.warn(
        "   Emails will not be sent. Check SMTP credentials in .env",
      );
      isEmailConfigured = false;
    });
} else {
  console.warn(
    "⚠️ Email not configured. Set SMTP_USER and SMTP_PASS in .env to enable email notifications",
  );
}

/**
 * Send email using nodemailer
 * @param {Object} options - Email options
 * @param {string} options.to - Recipient email
 * @param {string} options.subject - Email subject
 * @param {string} options.html - HTML content
 * @param {string} options.text - Plain text content
 * @returns {Promise<{success: boolean, messageId?: string, message?: string}>}
 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Header values must be a single line: CR/LF would let content inject headers
const singleLine = (value) => String(value ?? "").replace(/[\r\n]+/g, " ").trim();

/**
 * Build the nodemailer message. The sender is always the fixed system address
 * from env (SMTP_USER) — callers cannot set `from`, `replyTo` or other headers.
 * @returns {{ok: true, message: Object} | {ok: false, error: string}}
 */
export const buildMailOptions = (options) => {
  const to = singleLine(options.to);
  if (!EMAIL_RE.test(to)) return { ok: false, error: "Invalid email address" };

  const sender = process.env.SMTP_USER;
  if (!EMAIL_RE.test(sender || "")) return { ok: false, error: "Invalid sender email" };

  const appName = singleLine(process.env.APP_NAME || "ExpenseFlow").replace(/"/g, "");

  return {
    ok: true,
    message: {
      from: `"${appName}" <${sender}>`,
      to,
      subject: singleLine(options.subject),
      html: options.html,
      text: options.text,
    },
  };
};

export const sendEmail = async (options) => {
  if (!isEmailConfigured) {
    console.warn("⚠️ Email not configured, skipping email send");
    return { success: false, message: "Email not configured" };
  }

  // ✅ FIXED Mi5: Validate email format before sending
  const built = buildMailOptions(options);
  if (!built.ok) {
    // No addresses in logs (PII)
    console.error(`❌ Email not sent: ${built.error}`);
    return { success: false, error: built.error };
  }

  try {
    const info = await transporter.sendMail(built.message);

    console.log(`✅ Email sent: ${built.message.subject}`);
    return { success: true, messageId: info.messageId };
  } catch (error) {
    console.error("❌ Email send error:", error.message);
    return { success: false, error: error.message };
  }
};

/**
 * Check if email is enabled
 * @returns {boolean}
 */
export const isEmailEnabled = () => isEmailConfigured;

export default transporter;
