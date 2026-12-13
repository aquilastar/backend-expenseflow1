// backend/src/routes/auth.js
import express from "express";
import protect, { requireSignedToken, protectAllowDeactivated } from "../middleware/authMiddleware.js";
import validate from "../middleware/validate.js";
import {
  registerSchema,
  loginSchema,
  updateProfileSchema,
  changePasswordSchema,
  adminResetPasswordParams,
  adminResetPasswordSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from "../validation/schemas.js";
import {
  loginLimiter,
  registerLimiter,
  strictLimiter,
  forgotPasswordLimiter,
} from "../middleware/rateLimiter.js";
import { requireAdmin } from "../utils/roles.js";
import {
  register,
  login,
  getProfile,
  updateProfile,
  changePassword,
  logout,
  adminResetPassword,
  forgotPassword,
  resetPassword,
  resendVerification,
  verifyEmail,
} from "../controllers/authController.js";

const router = express.Router();

/**
 * @swagger
 * tags:
 *   name: Auth
 *   description: Authentication and user profile management
 */

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     summary: Register a new user
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password, firstName, lastName]
 *             properties:
 *               email: { type: string, format: email }
 *               password: { type: string, minLength: 8 }
 *               firstName: { type: string }
 *               lastName: { type: string }
 *               phone: { type: string }
 *               registerAsAdmin: { type: boolean }
 *               invitationToken: { type: string }
 *     responses:
 *       201:
 *         description: User registered successfully
 *       400:
 *         description: Validation error or user already exists
 *       500:
 *         description: Internal server error
 */
router.post("/register", registerLimiter, validate({ body: registerSchema }), register);

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Log in with email and password
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email: { type: string, format: email }
 *               password: { type: string }
 *     responses:
 *       200:
 *         description: Login successful, returns JWT token
 *       400:
 *         description: Missing fields
 *       401:
 *         description: Invalid credentials or inactive account
 *       500:
 *         description: Internal server error
 */
router.post("/login", loginLimiter, validate({ body: loginSchema }), login);

/**
 * @swagger
 * /api/auth/profile:
 *   get:
 *     summary: Get the authenticated user's profile
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: User profile object
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: User not found
 *       500:
 *         description: Internal server error
 */
// protectAllowDeactivated: still usable while the company is soft-deleted
router.get("/profile", protectAllowDeactivated, getProfile);

/**
 * @swagger
 * /api/auth/profile:
 *   put:
 *     summary: Update the authenticated user's profile
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               firstName: { type: string }
 *               lastName: { type: string }
 *               phone: { type: string }
 *               avatar: { type: string }
 *               preferences: { type: object }
 *     responses:
 *       200:
 *         description: Profile updated successfully
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: User not found
 *       500:
 *         description: Internal server error
 */
router.put("/profile", protectAllowDeactivated, validate({ body: updateProfileSchema }), updateProfile);

/**
 * @swagger
 * /api/auth/password:
 *   put:
 *     summary: Change the authenticated user's password
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currentPassword, newPassword]
 *             properties:
 *               currentPassword: { type: string }
 *               newPassword: { type: string, minLength: 8 }
 *     responses:
 *       200:
 *         description: Password updated successfully
 *       400:
 *         description: Validation error
 *       401:
 *         description: Current password incorrect
 *       404:
 *         description: User not found
 *       500:
 *         description: Internal server error
 */
router.put("/password", protectAllowDeactivated, validate({ body: changePasswordSchema }), changePassword);

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     summary: Log out everywhere (revokes every token of the current user)
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       204:
 *         description: All sessions ended (also returned if this token was already revoked)
 *       401:
 *         description: Missing, malformed or expired token
 */
router.post("/logout", requireSignedToken, logout);

/**
 * @swagger
 * /api/auth/forgot-password:
 *   post:
 *     summary: Email a password reset link (same response whether or not the account exists)
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email: { type: string, format: email }
 *     responses:
 *       200:
 *         description: Generic confirmation (no account enumeration)
 *       400:
 *         description: Invalid email format
 *       429:
 *         description: More than 5 requests per hour for this email address
 */
router.post("/forgot-password", forgotPasswordLimiter, validate({ body: forgotPasswordSchema }), forgotPassword);

/**
 * @swagger
 * /api/auth/reset-password:
 *   post:
 *     summary: Set a new password with a reset token (signs out every session)
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, newPassword]
 *             properties:
 *               token: { type: string }
 *               newPassword: { type: string }
 *     responses:
 *       200:
 *         description: Password reset; log in again
 *       400:
 *         description: Invalid or expired reset token, or weak password
 */
router.post("/reset-password", validate({ body: resetPasswordSchema }), resetPassword);

/**
 * @swagger
 * /api/auth/resend-verification:
 *   post:
 *     summary: Email a new verification link (the previous link stops working)
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Link sent
 *       401:
 *         description: Not authenticated
 *       409:
 *         description: Email is already verified
 *       429:
 *         description: More than 10 requests per minute
 */
router.post("/resend-verification", protectAllowDeactivated, strictLimiter, resendVerification);

/**
 * @swagger
 * /api/auth/verify-email:
 *   post:
 *     summary: Verify an email address with the token from the emailed link
 *     tags: [Auth]
 *     security: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token]
 *             properties:
 *               token: { type: string }
 *     responses:
 *       200:
 *         description: Email verified
 *       400:
 *         description: Verification link is invalid or has expired
 */
router.post("/verify-email", validate({ body: verifyEmailSchema }), verifyEmail);

/**
 * @swagger
 * /api/auth/users/{userId}/password:
 *   put:
 *     summary: Reset a company member's password (admin only); signs them out everywhere
 *     tags: [Auth]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: userId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [newPassword]
 *             properties:
 *               newPassword: { type: string }
 *     responses:
 *       200:
 *         description: Password reset and the user's tokens revoked
 *       400:
 *         description: Weak password or own account
 *       403:
 *         description: Not an admin, or user belongs to another company
 *       404:
 *         description: User not found
 */
router.put("/users/:userId/password", protect, requireAdmin, validate({ params: adminResetPasswordParams, body: adminResetPasswordSchema }), adminResetPassword);

export default router;
