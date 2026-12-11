// backend/src/services/tokens.js
//
// One-time tokens for emailed links. The raw token goes in the link only;
// the database stores its SHA-256 hash. Every write is a single atomic operation.
import crypto from "crypto";
import mongoose from "mongoose";
import VerificationToken from "../models/verificationToken.js";

export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
export const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export const hashToken = (rawToken) => crypto.createHash("sha256").update(String(rawToken)).digest("hex");

/**
 * Issue a token for `userId` and flow `type`, replacing any earlier token of the
 * same type for that user (latest link wins — one atomic upsert).
 * @returns {Promise<string>} the RAW token, for the emailed link only
 */
export const issueToken = async ({ userId, type, email, ttlMs, requestedIp = null, userAgent = null }) => {
  const rawToken = crypto.randomBytes(32).toString("hex");

  await VerificationToken.findOneAndUpdate(
    { userId, type },
    {
      $set: {
        tokenHash: hashToken(rawToken),
        email: email.toLowerCase(),
        expiresAt: new Date(Date.now() + ttlMs),
        usedAt: null,
        requestedIp,
        userAgent,
      },
    },
    { upsert: true, setDefaultsOnInsert: true },
  );

  return rawToken;
};

/**
 * Consume a token: succeeds at most once, and only while unused and unexpired.
 * The guard and the `usedAt` write happen in one findOneAndUpdate, so two
 * concurrent requests with the same token can't both succeed.
 * @returns {Promise<Document|null>} the consumed token, or null (unknown, used, expired, wrong type)
 */
export const consumeToken = async ({ rawToken, type }) => {
  if (typeof rawToken !== "string" || rawToken.length === 0) return null;

  const now = new Date();
  return VerificationToken.findOneAndUpdate(
    {
      tokenHash: hashToken(rawToken),
      type,
      usedAt: null,
      expiresAt: mongoose.trusted({ $gt: now }),
    },
    { $set: { usedAt: now } },
    { new: true },
  );
};
