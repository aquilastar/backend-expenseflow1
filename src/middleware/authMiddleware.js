// backend/src/middleware/authMiddleware.js
import jwt from "jsonwebtoken";
import User from "../models/user.js";
import Company from "../models/company.js";
import config from "../config/env.js";

const DEBUG = process.env.NODE_ENV === "development";
const TOKEN_PREFIX = "Bearer ";

const ERROR_MESSAGES = {
  NO_TOKEN: "Authentication required. Please log in.",
  INVALID_TOKEN: "Invalid authentication token. Please log in again.",
  EXPIRED_TOKEN: "Your session has expired. Please log in again.",
  USER_NOT_FOUND: "User account not found. Please contact support.",
  SERVER_ERROR: "Authentication service temporarily unavailable.",
};

const createErrorResponse = (type, details = {}) => ({
  success: false,
  error: ERROR_MESSAGES[type] || "Authentication failed",
  code: `AUTH_${type}`,
  timestamp: new Date().toISOString(),
  ...(DEBUG && { details }),
});

/**
 * Read and verify the Bearer token (signature + expiry only).
 * Resolves to { payload } or { error } with the ERROR_MESSAGES key to send.
 */
const readBearerToken = (req) => {
  const authHeader = req.header("Authorization");

  if (!authHeader) return { error: "NO_TOKEN" };
  if (!authHeader.startsWith(TOKEN_PREFIX)) return { error: "INVALID_TOKEN" };

  const token = authHeader.replace(TOKEN_PREFIX, "").trim();
  if (!token) return { error: "NO_TOKEN" };

  try {
    const payload = jwt.verify(token, config.jwt.secret);
    if (!payload.userId) return { error: "INVALID_TOKEN" };
    return { payload, token };
  } catch (jwtError) {
    return { error: jwtError.name === "TokenExpiredError" ? "EXPIRED_TOKEN" : "INVALID_TOKEN" };
  }
};

/**
 * Build the auth middleware. By default it also rejects members of a
 * soft-deleted company (403 COMPANY_DEACTIVATED); `allowDeactivatedCompany`
 * lets them through for the few routes they still need (own profile/password,
 * viewing the company, restoring or hard-deleting it).
 */
const createProtect = ({ allowDeactivatedCompany = false } = {}) => async (req, res, next) => {
  const startTime = Date.now();

  try {
    if (DEBUG) {
      console.log("\n" + "═".repeat(50));
      console.log("🔐 AUTHENTICATION MIDDLEWARE STARTED");
      console.log("═".repeat(50));
    }

    const { payload: decoded, token, error } = readBearerToken(req);
    if (error) {
      if (DEBUG) console.log("❌ Token rejected:", error);
      return res.status(401).json(createErrorResponse(error));
    }

    if (DEBUG) console.log("🔍 Looking up user by ID:", decoded.userId);

    // Read fresh on every request (no cache), so a logout or password change
    // takes effect on the very next request.
    const user = await User.findById(decoded.userId).select("-password");

    // Missing user, deactivated user and revoked token all get the SAME response,
    // so a caller can't tell which one applies.
    if (!user) {
      if (DEBUG) console.log("❌ User not found");
      return res.status(401).json(createErrorResponse("EXPIRED_TOKEN"));
    }

    // ✅ FIXED C4: Check if user is active (not deactivated)
    if (!user.isActive) {
      if (DEBUG) console.log("❌ User account is deactivated:", user._id);
      console.warn(`⚠️  Deactivated user attempted access (ID: ${user._id})`);
      return res.status(401).json(createErrorResponse("EXPIRED_TOKEN"));
    }

    // Revoked by logout or a password change/reset: issued for an older version.
    // Legacy tokens (issued before `tv` existed) carry no `tv` and count as 0, so
    // they keep working only until the user's first logout/password change.
    if ((decoded.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      if (DEBUG) console.log("❌ Token revoked");
      return res.status(401).json(createErrorResponse("EXPIRED_TOKEN"));
    }

    if (DEBUG) {
      console.log("✅ User found:", {
        id: user._id,
        email: user.email,
        globalRole: user.globalRole,
        companyId: user.companyId || "none",
      });
    }

    // Soft-deleted company: block company data unless this route allows it
    if (user.companyId) {
      const company = await Company.findById(user.companyId, { deletedAt: 1 }).lean();
      req.companyDeactivated = Boolean(company?.deletedAt);
      if (req.companyDeactivated && !allowDeactivatedCompany) {
        return res.status(403).json({
          success: false,
          error: "Company is deactivated",
          code: "COMPANY_DEACTIVATED",
        });
      }
    }

    req.user = user;
    req.token = token;
    req.tokenPayload = decoded;

    req.authInfo = {
      userId: user._id.toString(),
      email: user.email,
      globalRole: user.globalRole,
      companyId: user.companyId?.toString() || null,
      authenticatedAt: new Date().toISOString(),
    };

    const elapsedTime = Date.now() - startTime;

    if (DEBUG) {
      console.log("✅ AUTHENTICATION SUCCESSFUL");
      console.log("   User:", user.email);
      console.log("   Role:", user.globalRole);
      console.log("   Company:", user.companyId || "none");
      console.log("   Time:", elapsedTime + "ms");
      console.log("═".repeat(50) + "\n");
    }

    next();
  } catch (error) {
    const elapsedTime = Date.now() - startTime;
    console.error("❌ AUTHENTICATION CRITICAL ERROR:", error);

    return res.status(500).json({
      success: false,
      error: "Authentication failed",
      ...(DEBUG && { details: error.message }),
    });
  }
};

/**
 * Weaker check, for logout only: the token must be correctly signed and not
 * expired, but may already be revoked — so logging out twice with the same
 * token is a harmless no-op instead of a 401. Sets req.tokenPayload.
 */
export const requireSignedToken = (req, res, next) => {
  const { payload, error } = readBearerToken(req);
  if (error) return res.status(401).json(createErrorResponse(error));

  req.tokenPayload = payload;
  next();
};

const protect = createProtect();

// For routes members of a soft-deleted company may still use
export const protectAllowDeactivated = createProtect({ allowDeactivatedCompany: true });

export default protect;
