import dotenv from "dotenv";
dotenv.config();

import { v2 as cloudinary } from "cloudinary";
import streamifier from "streamifier";
import config from "../config/env.js";

// ✅ FIXED: Use config object for Cloudinary credentials
cloudinary.config({
  cloud_name: config.cloudinary.cloudName,
  api_key: config.cloudinary.apiKey,
  api_secret: config.cloudinary.apiSecret,
});

// Validate configuration
if (!config.cloudinary.isConfigured) {
  console.warn("⚠️ Cloudinary not fully configured. File uploads will fail.");
  console.warn(
    "   Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET in .env",
  );
}

/**
 * Upload receipt/document to Cloudinary as a PRIVATE asset.
 * - Stored under a server-generated random id (never the client filename)
 * - type "authenticated": no public URL works; access only via signed URLs
 *   from getReceiptDownloadUrl()
 * @param {Buffer} buffer - File buffer from multer
 * @param {string} fileId - Server-generated unique id (crypto.randomUUID())
 * @param {string} companyId - Company ID for folder organization
 * @param {string} expenseId - Expense ID for folder organization
 * @returns {Promise<{publicId, format, size, resourceType, deliveryType}>}
 */
export const uploadReceiptToCloudinary = (
  buffer,
  fileId,
  companyId,
  expenseId,
) => {
  return new Promise((resolve, reject) => {
    try {
      // Create upload stream
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: `expenses/${companyId}/${expenseId}`,
          public_id: fileId,
          type: "authenticated",
          overwrite: false,
          resource_type: "auto",
          transformation: [
            // Apply transformations for images
            {
              width: 1200,
              height: 1200,
              crop: "limit",
              quality: "auto:good",
            },
          ],
        },
        (error, result) => {
          if (error) {
            reject(error);
          } else {
            resolve({
              publicId: result.public_id,
              format: result.format,
              size: result.bytes,
              resourceType: result.resource_type,
              deliveryType: "authenticated",
            });
          }
        },
      );

      // Pipe buffer through streamifier to upload stream
      streamifier.createReadStream(buffer).pipe(stream);
    } catch (error) {
      reject(error);
    }
  });
};

/** How long a receipt download link stays valid */
export const RECEIPT_URL_TTL_SECONDS = 300;

/**
 * Short-lived signed download URL for a receipt (private or legacy public).
 * @param {Object} receipt - Receipt subdocument
 * @returns {{url: string, expiresAt: Date}}
 */
export const getReceiptDownloadUrl = (receipt) => {
  const expiresAt = Math.floor(Date.now() / 1000) + RECEIPT_URL_TTL_SECONDS;
  const format =
    receipt.format || receipt.fileName.split(".").pop()?.toLowerCase() || "";

  const url = cloudinary.utils.private_download_url(receipt.cloudinaryId, format, {
    resource_type: receipt.resourceType || "image",
    type: receipt.deliveryType || "upload",
    expires_at: expiresAt,
  });

  return { url, expiresAt: new Date(expiresAt * 1000) };
};

/**
 * Delete receipt from Cloudinary
 * @param {string} publicId - Cloudinary public ID
 * @param {Object} [options]
 * @param {string} [options.type] - "authenticated" (new) or "upload" (legacy)
 * @param {string} [options.resourceType] - Cloudinary resource type
 * @returns {Promise<{success: boolean, message: string}>}
 */
export const deleteReceiptFromCloudinary = async (publicId, options = {}) => {
  try {
    const result = await cloudinary.uploader.destroy(publicId, {
      type: options.type || "upload",
      resource_type: options.resourceType || "image",
    });

    return {
      success: result.result === "ok",
      message:
        result.result === "ok"
          ? "Receipt deleted successfully"
          : "Failed to delete receipt",
    };
  } catch (error) {
    console.error("❌ Error deleting from Cloudinary:", error);
    return {
      success: false,
      message: error.message,
    };
  }
};

export default cloudinary;
