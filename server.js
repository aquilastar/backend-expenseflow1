import mongoose from "mongoose";

// ✅ FIXED: Import config FIRST before anything else
import config, { validateConfig } from "./src/config/env.js";
import app from "./src/app.js";
import { startWeeklyDigestJob, stopWeeklyDigestJob } from "./src/jobs/weeklyDigest.js";
import { startRecurringExpensesJob, stopRecurringExpensesJob } from "./src/jobs/recurringExpenses.js";

// ✅ ADDED: Validate configuration on startup
validateConfig();

process.env.MONGOOSE_DRIVER_SILENT = "true";

// MongoDB Connection
const connectDB = async () => {
  try {
    console.log("🔄 Connecting to MongoDB...");

    await mongoose.connect(config.mongodb.uri, {
      serverSelectionTimeoutMS: 5000,
    });

    console.log("✅ MongoDB Connected Successfully!");

    // Event listeners
    mongoose.connection.on("error", (err) => {
      console.error("❌ MongoDB connection error:", err);
    });

    mongoose.connection.on("disconnected", () => {
      console.log("⚠️ MongoDB disconnected");
    });
  } catch (error) {
    console.error("❌ MongoDB Connection Failed:");
    console.error("   Error:", error.message);

    if (error.message.includes("queryTxt ETIMEOUT")) {
      console.log("\n💡 DNS Resolution Issue Detected!");
      console.log("   Try these solutions:");
      console.log("   1. Check your internet connection");
      console.log("   2. Use mobile hotspot if available");
      console.log("   3. Restart your router");
      console.log("   4. Try again in a few minutes");
    }

    process.exit(1);
  }
};

// Connect to database
connectDB();

// Scheduled jobs (each a no-op unless enabled in env; never in tests)
startWeeklyDigestJob();
startRecurringExpensesJob();

// Start server
const PORT = config.server.port;
const server = app.listen(PORT, () => {
  console.log(`✅ Server running on port ${PORT}`);
  console.log(`🌐 http://localhost:${PORT}`);
  console.log(`📊 Health: http://localhost:${PORT}/health`);
  console.log(`🔒 Environment: ${config.server.env}`);
  console.log(`🌍 CORS Origins: ${config.frontend.corsOrigins.join(", ")}`);
  if (config.server.env !== "production") {
    console.log(`📚 Swagger UI: http://localhost:${PORT}/api/docs`);
  }
});

// Graceful shutdown
const shutdown = (signal) => {
  console.log(`\n⚠️  Received ${signal}. Shutting down...`);

  server.close(async () => {
    await stopWeeklyDigestJob();
    await stopRecurringExpensesJob();
    console.log("🔌 HTTP server closed");

    try {
      await mongoose.connection.close();
      console.log("🔌 MongoDB connection closed");
      process.exit(0);
    } catch (err) {
      console.error("Error closing MongoDB:", err);
      process.exit(1);
    }
  });

  // Force shutdown after 10 seconds
  setTimeout(() => {
    console.error("⚠️  Forcing shutdown...");
    process.exit(1);
  }, 10000);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// Handle unhandled rejections
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
});

export default app;
