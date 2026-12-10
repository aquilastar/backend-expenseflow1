// backend/src/app.js
// Builds and exports the configured Express app.
// Does NOT connect to MongoDB or listen on a port — see server.js for that.
import express from "express";
import mongoose from "mongoose";
import helmet from "helmet";
import mongoSanitize from "express-mongo-sanitize";
import swaggerUi from "swagger-ui-express";
import swaggerSpec from "./config/swagger.js";

import config from "./config/env.js";
import corsMiddleware from "./config/cors.js";
import { apiLimiter } from "./middleware/rateLimiter.js";

// Route imports
import authRoutes from "./routes/auth.js";
import expenseRoutes from "./routes/expenses.js";
import companyRoutes from "./routes/companies.js";
import analyticsRoutes from "./routes/analytics.js";
import budgetRoutes from "./routes/budgets.js";
import invitationRoutes from "./routes/invitations.js";
import auditLogRoutes from "./routes/auditLogs.js";

const app = express();
mongoose.set("strictQuery", false);
mongoose.set("sanitizeFilter", true);
process.env.SUPPRESS_NO_CONFIG_WARNING = "true";

// ✅ FIXED: Apply CORS before all other middleware (with whitelist)
app.use(corsMiddleware);

app.use(helmet());

// Middleware
app.use(express.json());
// Must run after body parsing, otherwise req.body is not sanitized
app.use(mongoSanitize());

// ✅ FIXED: Apply global API rate limiting (with test environment bypass)
if (process.env.NODE_ENV !== "test") {
  app.use("/api/", apiLimiter);
}

// ✅ Swagger UI — development only
if (config.server.env !== "production") {
  app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));
}

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/expenses", expenseRoutes);
app.use("/api/companies", companyRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/budgets", budgetRoutes);
app.use("/api/invitations", invitationRoutes);
app.use("/api/audit-logs", auditLogRoutes);

// Health check
app.get("/health", (req, res) => {
  const dbState = mongoose.connection.readyState;
  // 1 = connected, anything else = not ready
  if (dbState !== 1) {
    return res.status(503).json({
      status: "UNAVAILABLE",
      database: "disconnected",
      timestamp: new Date().toISOString(),
    });
  }
  res.json({
    status: "OK",
    timestamp: new Date().toISOString(),
    database: "connected",
    uptime: process.uptime(),
  });
});

// Welcome route
app.get("/", (req, res) => {
  res.json({
    message: "ExpenseFlow Backend API",
    version: "1.0.0",
    status: "running",
    endpoints: {
      auth: "/api/auth",
      expenses: "/api/expenses",
      companies: "/api/companies",
      analytics: "/api/analytics",
      budgets: "/api/budgets",
      invitations: "/api/invitations",
      auditLogs: "/api/audit-logs",
      docs: config.server.env !== "production" ? "/api/docs" : null,
    },
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: `Route ${req.method} ${req.url} not found`,
  });
});

// ✅ Global error handler — distinguishes operational vs unexpected errors
app.use((err, req, res, next) => {
  // Log all errors server-side
  console.error("Server error:", err);

  // Operational errors: known, intentional (thrown via AppError)
  if (err.isOperational) {
    return res.status(err.statusCode).json({
      success: false,
      status: err.status,
      error: err.message,
      ...(config.server.isDevelopment && { stack: err.stack }),
    });
  }

  // Unexpected / programmer errors: don't leak details to client
  res.status(500).json({
    success: false,
    status: "error",
    error: "Internal server error",
    ...(config.server.isDevelopment && {
      details: err.message,
      stack: err.stack,
    }),
  });
});

export default app;
