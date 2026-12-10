/**
 * CORS configuration
 * Restricts API access to whitelisted origins
 */

import cors from "cors";
import config from "./env.js";
import AppError from "../utils/AppError.js";

/**
 * Create CORS options with whitelisted origins
 * @returns {Object} CORS configuration object
 */
export const getCorsOptions = () => {
  const allowedOrigins = config.frontend.corsOrigins;

  return {
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps or curl requests)
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        // 403 AppError → handled by the global error handler in src/app.js
        console.warn(`⚠️  CORS violation from origin: ${origin}`);
        callback(new AppError("Access denied - CORS policy violation", 403), false);
      }
    },
    credentials: true, // Allow cookies/auth headers
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    maxAge: 86400, // 24 hours
    optionsSuccessStatus: 200,
  };
};

/**
 * Create and return configured CORS middleware
 */
export const corsMiddleware = cors(getCorsOptions());

export default corsMiddleware;

/**this files represents who could talk to my backend ,
 * because without proper controlling CORS your api could potentially
 *  be called from websites you didnt intend to allow
 * only the frontend is allowed */
