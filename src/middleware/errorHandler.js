// backend/src/middleware/errorHandler.js
import config from "../config/env.js";

/**
 * Map an error to { statusCode, message, extra }.
 * Order matters: known operational errors first, generic 500 last.
 */
const mapError = (err) => {
  // Operational errors: known, intentional (thrown via AppError, incl. CORS rejections)
  if (err.isOperational) {
    return {
      statusCode: err.statusCode,
      message: err.message,
      ...(err.errors && { extra: { errors: err.errors } }),
    };
  }

  // Mongoose schema validation failed → 400 with the same
  // `errors: [{ field, message }]` shape as request validation (middleware/validate.js)
  if (err.name === "ValidationError" && err.errors) {
    const errors = Object.entries(err.errors).map(([field, e]) => ({ field, message: e.message }));
    return { statusCode: 400, message: "Validation failed", extra: { errors } };
  }

  // Mongoose could not cast a value (e.g. malformed ObjectId) → 400
  if (err.name === "CastError") {
    const value =
      typeof err.value === "object" ? JSON.stringify(err.value) : String(err.value);
    return { statusCode: 400, message: `Invalid ${err.path}: ${value.slice(0, 100)}` };
  }

  // Mongo unique index violation → 409 (field name only, never the value)
  if (err.code === 11000) {
    const field = Object.keys(err.keyValue || err.keyPattern || {})[0] || "unknown";
    return { statusCode: 409, message: `Duplicate value for field: ${field}` };
  }

  // express.json() could not parse the request body → 400
  if (err.type === "entity.parse.failed" || (err instanceof SyntaxError && "body" in err)) {
    return { statusCode: 400, message: "Invalid JSON payload" };
  }

  // Unexpected / programmer errors: don't leak details to client
  return { statusCode: 500, message: "Internal server error", unexpected: true };
};

// ✅ Global error handler — must be mounted after all routes
const errorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  // Log all errors server-side
  console.error("Server error:", err);

  const { statusCode, message, extra, unexpected } = mapError(err);

  res.status(statusCode).json({
    success: false,
    status: `${statusCode}`.startsWith("4") ? "fail" : "error",
    error: message,
    ...extra,
    // Stack traces and raw messages only ever leave the server in development
    ...(config.server.isDevelopment && {
      ...(unexpected && { details: err.message }),
      stack: err.stack,
    }),
  });
};

export default errorHandler;
