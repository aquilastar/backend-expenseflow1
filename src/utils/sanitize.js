// backend/src/utils/sanitize.js
import xss from "xss";

/**
 * Text sanitization utilities
 * Uses the `xss` package for comprehensive XSS protection.
 */

/**
 * Sanitize text input to prevent XSS attacks.
 * Uses the battle-tested `xss` library for comprehensive protection.
 * @param {string} text - The text to sanitize
 * @returns {string|null|undefined} - Sanitized text, or original null/undefined preserved
 */
export const sanitizeText = (text) => {
  // ✅ FIX: Preserve null/undefined so optional fields like vendor and notes
  //         are stored as null in MongoDB instead of "", which would break
  //         frontend truthiness checks like `if (expense.vendor)`.
  if (text === undefined || text === null) return text;
  if (typeof text !== "string") return "";

  return xss(text).trim();
};

/**
 * Sanitize filename for safe storage
 * Removes special characters and normalizes spaces
 * @param {string} filename - The filename to sanitize
 * @returns {string} - Sanitized filename
 */
export const sanitizeFilename = (filename) => {
  if (!filename || typeof filename !== "string") {
    return "unnamed_file";
  }

  // Get file extension
  const lastDotIndex = filename.lastIndexOf(".");
  const name =
    lastDotIndex > 0 ? filename.substring(0, lastDotIndex) : filename;
  const ext = lastDotIndex > 0 ? filename.substring(lastDotIndex) : "";

  // Sanitize the name part
  const sanitizedName = name
    .replace(/[^a-zA-Z0-9_\-\s]/g, "") // Only allow alphanumeric, underscore, hyphen, space
    .replace(/\s+/g, "_") // Replace spaces with underscores
    .substring(0, 100); // Limit length

  // Sanitize extension (only allow common file types)
  const allowedExtensions = [
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".webp", // Images
    ".pdf",
    ".doc",
    ".docx", // Documents
    ".txt",
    ".csv",
    ".xlsx",
    ".xls", // Data files
  ];

  const sanitizedExt = allowedExtensions.includes(ext.toLowerCase())
    ? ext.toLowerCase()
    : "";

  return sanitizedName + sanitizedExt || "unnamed_file";
};
