// backend/src/config/env.js

import dotenv from "dotenv";

// Load .env file
dotenv.config();

/**
 * Main configuration object
 */
const config = {
  // Server configuration
  server: {
    port: parseInt(process.env.PORT) || 5000,
    env: process.env.NODE_ENV || "development",
    nodeEnv: process.env.NODE_ENV || "development",
    frontendUrl: process.env.FRONTEND_URL || "http://localhost:5173",
    isProduction: process.env.NODE_ENV === "production",
    isDevelopment: process.env.NODE_ENV === "development",
    isTest: process.env.NODE_ENV === "test",
    // Number of trusted proxy hops ("true" = 1); anything else = don't trust
    trustProxy:
      process.env.TRUST_PROXY === "true"
        ? 1
        : parseInt(process.env.TRUST_PROXY) > 0
          ? parseInt(process.env.TRUST_PROXY)
          : false,
  },

  // Database configuration
  database: {
    uri:
      process.env.MONGODB_URI ||
      (process.env.MONGODB_USER &&
      process.env.MONGODB_PASS &&
      process.env.MONGODB_HOST
        ? `mongodb+srv://${process.env.MONGODB_USER}:${process.env.MONGODB_PASS}@${process.env.MONGODB_HOST}/${process.env.MONGODB_DB || "expenseflow"}?retryWrites=true&w=majority`
        : null),
  },

  // Shorthand for compatibility
  mongodb: {
    uri:
      process.env.MONGODB_URI ||
      (process.env.MONGODB_USER &&
      process.env.MONGODB_PASS &&
      process.env.MONGODB_HOST
        ? `mongodb+srv://${process.env.MONGODB_USER}:${process.env.MONGODB_PASS}@${process.env.MONGODB_HOST}/${process.env.MONGODB_DB || "expenseflow"}?retryWrites=true&w=majority`
        : null),
  },

  // JWT configuration
  jwt: {
    secret: process.env.JWT_SECRET,
    expiresIn: process.env.JWT_EXPIRE || "7d",
    algorithm: "HS256",
  },

  // Frontend configuration
  frontend: {
    url: process.env.FRONTEND_URL || "http://localhost:5173",
    corsOrigins: (
      process.env.CORS_ORIGINS ||
      "http://localhost:5173,http://localhost:5174,http://localhost:3000"
    )
      .split(",")
      .map((o) => o.trim()),
  },

  // Cloudinary configuration
  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    apiKey: process.env.CLOUDINARY_API_KEY,
    apiSecret: process.env.CLOUDINARY_API_SECRET,
    isConfigured: !!(
      process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
    ),
  },

  // Email configuration
  email: {
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port: parseInt(process.env.SMTP_PORT) || 587,
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
    fromName:
      process.env.SMTP_FROM_NAME || process.env.APP_NAME || "ExpenseFlow",
    fromEmail: process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER,
    appName: process.env.APP_NAME || "ExpenseFlow",
    isConfigured: !!(process.env.SMTP_USER && process.env.SMTP_PASS),
  },

  // Weekly digest schedule (src/jobs/weeklyDigest.js). Off unless DIGEST_ENABLED=true.
  digest: {
    enabled: process.env.DIGEST_ENABLED === "true",
    cron: process.env.DIGEST_CRON || "0 9 * * 1", // Mondays 09:00
    timezone: process.env.DIGEST_TIMEZONE || "UTC",
    sendDelayMs:
      parseInt(process.env.DIGEST_SEND_DELAY_MS) >= 0 ? parseInt(process.env.DIGEST_SEND_DELAY_MS) : 200,
  },

  // Recurring expenses job (src/jobs/recurringExpenses.js). Off unless RECURRING_ENABLED=true.
  // Daily is enough: occurrences are whole days and each series carries its own nextRunAt.
  recurring: {
    enabled: process.env.RECURRING_ENABLED === "true",
    cron: process.env.RECURRING_CRON || "15 2 * * *", // every day 02:15
    timezone: process.env.RECURRING_TIMEZONE || "UTC",
    batchLimit: parseInt(process.env.RECURRING_BATCH_LIMIT) > 0 ? parseInt(process.env.RECURRING_BATCH_LIMIT) : 500,
  },
};

/**
 * Validate required environment variables
 * @throws {Error} If any required env var is missing
 */
export function validateConfig() {
  const required = [
    { key: "MONGODB_URI", value: config.database.uri, name: "Database URI" },
    { key: "JWT_SECRET", value: config.jwt.secret, name: "JWT Secret" },
  ];

  const missing = required.filter((item) => !item.value);

  if (missing.length > 0 && !config.server.isTest) {
    console.error("\n❌ CRITICAL: Missing required environment variables:\n");
    missing.forEach((item) => {
      console.error(`   - ${item.name} (${item.key})`);
    });
    console.error(
      "\nPlease check your .env file and ensure all required variables are set.\n",
    );
    throw new Error("Missing required environment variables");
  }

  // Validate JWT secret strength in production
  if (
    config.jwt.secret &&
    config.jwt.secret.length < 32 &&
    config.server.isProduction
  ) {
    console.warn(
      "\n⚠️  WARNING: JWT_SECRET should be at least 32 characters in production\n",
    );
  }

  // Log optional service warnings
  const warnings = [];

  if (!config.cloudinary.isConfigured) {
    warnings.push("Cloudinary not configured - file uploads will fail");
  }

  if (!config.email.isConfigured) {
    warnings.push("Email not configured - notifications will be disabled");
  }

  if (warnings.length > 0 && config.server.isDevelopment) {
    console.warn("\n⚠️  Optional services not configured:");
    warnings.forEach((w) => console.warn(`   - ${w}`));
    console.warn();
  }

  // Log configuration status in development
  if (config.server.isDevelopment) {
    console.log("📋 Configuration loaded:");
    console.log(`   Environment: ${config.server.nodeEnv}`);
    console.log(
      `   Database: ${config.database.uri ? "Configured ✓" : "Missing ✗"}`,
    );
    console.log(`   JWT: ${config.jwt.secret ? "Configured ✓" : "Missing ✗"}`);
    console.log(
      `   Cloudinary: ${config.cloudinary.isConfigured ? "Configured ✓" : "Not configured"}`,
    );
    console.log(
      `   Email: ${config.email.isConfigured ? "Configured ✓" : "Not configured"}`,
    );
  }
}

// Export default config object
export default config;
