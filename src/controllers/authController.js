// backend/src/controllers/authController.js
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import User from "../models/user.js";
import Company from "../models/company.js";
import Invitation from "../models/invitation.js";
import { auditLogger, logAction } from "../utils/auditLogger.js";
import { sendPasswordResetEmail, sendVerificationEmail } from "../utils/emailService.js";
import {
  issueToken,
  consumeToken,
  PASSWORD_RESET_TTL_MS,
  EMAIL_VERIFY_TTL_MS,
} from "../services/tokens.js";
import config from "../config/env.js";
import catchAsync from "../utils/catchAsync.js";
import AppError from "../utils/AppError.js";

// `tv` = the user's tokenVersion; bumping it (password change/reset) revokes the token
const generateToken = (user) =>
  jwt.sign({ userId: user._id, tv: user.tokenVersion || 0 }, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn,
  });

// Request bodies are validated by Zod at the route (src/validation/schemas.js):
// required fields, types and password rules are guaranteed in req.validated.body.

const FORGOT_PASSWORD_MESSAGE = "If an account exists for that email, a password reset link has been sent.";
const INVALID_RESET_MESSAGE = "Invalid or expired reset token";
const INVALID_VERIFY_MESSAGE = "Verification link is invalid or has expired";

const requestMeta = (req) => ({ requestedIp: req.ip || null, userAgent: req.get("user-agent") || null });

// Issue an email_verify token (replacing any earlier one) and email the link.
// Failures are logged, never thrown: registration must not fail on email.
const sendVerificationLink = async (user, req) => {
  try {
    const token = await issueToken({
      userId: user._id,
      type: "email_verify",
      email: user.email,
      ttlMs: EMAIL_VERIFY_TTL_MS,
      ...requestMeta(req),
    });
    return await sendVerificationEmail(user, token, "24 hours");
  } catch (error) {
    console.error("Failed to send verification email (non-blocking):", error.message);
    return { success: false };
  }
};

// POST /api/auth/register
export const register = catchAsync(async (req, res, next) => {
  const { email, password, firstName, lastName, phone, registerAsAdmin, invitationToken } = req.validated.body;

  const existingUser = await User.findOne({ email: email.toLowerCase() });
  if (existingUser) return next(new AppError("User already exists", 400));

  let role = "manager";
  let companyId = null;
  let invitation = null;

  if (registerAsAdmin) role = "admin";

  if (invitationToken) {
    // Looked up by hash; raw tokens are never stored
    invitation = await Invitation.findActiveByToken(invitationToken);

    // An invitation into a soft-deleted company can't be used
    if (invitation && !(await Company.exists({ _id: invitation.companyId, deletedAt: null }))) invitation = null;

    if (!invitation) return next(new AppError("Invalid or expired invitation", 400));

    if (invitation.email.toLowerCase() !== email.toLowerCase()) {
      return next(new AppError("Email doesn't match invitation", 400));
    }

    companyId = invitation.companyId;
    role = "manager";
  }

  const hashedPassword = await bcrypt.hash(password, 12);

  const user = await User.create({
    email: email.toLowerCase(),
    password: hashedPassword,
    firstName,
    lastName,
    phone,
    globalRole: role,
    companyId,
    joinedCompanyAt: companyId ? new Date() : null,
    // The invitation link was emailed to this exact address, which proves it
    emailVerified: Boolean(invitation),
  });

  if (invitation) {
    await invitation.accept(user._id);
    const company = await Company.findById(companyId);
    if (company) await company.addManager(user._id);
    await auditLogger.invitationAccepted(invitation._id, user._id, companyId);
  } else {
    // No welcome email exists, so this verification email is the only one sent
    await sendVerificationLink(user, req);
  }

  await auditLogger.userCreated(
    user._id,
    user._id,
    { email: user.email, role: user.globalRole, registrationType: registerAsAdmin ? "admin" : "manager_invitation" },
    companyId
  );

  const token = generateToken(user);

  console.log("✅ User registered:", { email: user.email, role: user.globalRole, companyId: user.companyId });

  res.status(201).json({
    success: true,
    message: "User registered successfully",
    token,
    user: user.toSafeObject(),
    nextStep: role === "admin" ? "create_company" : "complete",
  });
});

// POST /api/auth/login
export const login = catchAsync(async (req, res, next) => {
  const { email, password } = req.validated.body;

  const user = await User.findOne({ email: email.toLowerCase() });
  if (!user) return next(new AppError("Invalid email or password", 401));

  const isPasswordValid = await bcrypt.compare(password, user.password);
  if (!isPasswordValid) return next(new AppError("Invalid email or password", 401));

  if (!user.isActive) return next(new AppError("Invalid email or password", 401));

  await auditLogger.login(user._id, user.companyId, req.ip, req.get("user-agent"));

  const token = generateToken(user);

  console.log("✅ Login successful:", user.email);

  res.json({ success: true, message: "Login successful", token, user: user.toSafeObject() });
});

// GET /api/auth/profile
export const getProfile = catchAsync(async (req, res, next) => {
  const user = await User.findById(req.user._id)
    .select("-password")
    .populate("companyId", "name industry logo currency");

  if (!user) return next(new AppError("User not found", 404));

  res.json({ success: true, user: user.toSafeObject() });
});

// PUT /api/auth/profile
export const updateProfile = catchAsync(async (req, res, next) => {
  const { firstName, lastName, phone, preferences, avatar } = req.validated.body;

  const user = await User.findById(req.user._id);
  if (!user) return next(new AppError("User not found", 404));

  const changes = {};
  if (firstName && firstName !== user.firstName) { changes.firstName = { from: user.firstName, to: firstName }; user.firstName = firstName; }
  if (lastName && lastName !== user.lastName) { changes.lastName = { from: user.lastName, to: lastName }; user.lastName = lastName; }
  if (phone !== undefined && phone !== user.phone) { changes.phone = { from: user.phone, to: phone }; user.phone = phone; }
  if (avatar !== undefined && avatar !== user.avatar) { changes.avatar = { from: user.avatar, to: avatar }; user.avatar = avatar; }
  if (preferences) {
    changes.preferences = { from: user.preferences, to: { ...user.preferences, ...preferences } };
    user.preferences = { ...user.preferences, ...preferences };
  }

  await user.save();

  if (Object.keys(changes).length > 0) {
    await auditLogger.userUpdated(user._id, user._id, changes, user.companyId);
  }

  res.json({ success: true, message: "Profile updated successfully", user: user.toSafeObject() });
});

// POST /api/auth/forgot-password
// Always the same 200 body. It is sent BEFORE any account-dependent work, so the
// status, the body and the response time are identical whether or not the
// email belongs to an account.
export const forgotPassword = async (req, res) => {
  const { email } = req.validated.body;

  res.json({ success: true, message: FORGOT_PASSWORD_MESSAGE });

  try {
    const user = await User.findOne({ email, isActive: true });
    if (!user) return;

    const token = await issueToken({
      userId: user._id,
      type: "password_reset",
      email: user.email,
      ttlMs: PASSWORD_RESET_TTL_MS,
      ...requestMeta(req),
    });
    await sendPasswordResetEmail(user, token, "1 hour");
  } catch (error) {
    // Response already sent; never log the token or the address
    console.error("Password reset request failed after responding:", error.message);
  }
};

// POST /api/auth/reset-password
// Consumes the token atomically, then sets the new password AND bumps
// tokenVersion in one update (all sessions revoked). No auto-login: the user
// signs in again with the new password.
export const resetPassword = catchAsync(async (req, res, next) => {
  const { token, newPassword } = req.validated.body;

  const consumed = await consumeToken({ rawToken: token, type: "password_reset" });
  if (!consumed) return next(new AppError(INVALID_RESET_MESSAGE, 400));

  // Only while the account still has the address the link was sent to
  const user = await User.updatePassword(
    { _id: consumed.userId, email: consumed.email, isActive: true },
    newPassword,
  );
  if (!user) return next(new AppError(INVALID_RESET_MESSAGE, 400));

  await auditLogger.userUpdated(
    user._id,
    user._id,
    { action: "password_reset_via_email", timestamp: new Date().toISOString() },
    user.companyId
  );

  res.json({ success: true, message: "Password has been reset. Please log in with your new password." });
});

// POST /api/auth/resend-verification  (authenticated)
export const resendVerification = catchAsync(async (req, res, next) => {
  if (req.user.emailVerified) return next(new AppError("Email is already verified", 409));

  await sendVerificationLink(req.user, req);

  res.json({ success: true, message: "A new verification link has been sent to your email address." });
});

// POST /api/auth/verify-email
// The emailed link opens the frontend (/verify-email?token=...), which posts the
// token here — the same pattern as invitations and password reset.
export const verifyEmail = catchAsync(async (req, res, next) => {
  const { token } = req.validated.body;

  const consumed = await consumeToken({ rawToken: token, type: "email_verify" });
  if (!consumed) return next(new AppError(INVALID_VERIFY_MESSAGE, 400));

  // Rejected if the account's email changed after the link was sent
  const result = await User.updateOne(
    { _id: consumed.userId, email: consumed.email },
    { $set: { emailVerified: true } },
  );
  if (result.matchedCount === 0) return next(new AppError(INVALID_VERIFY_MESSAGE, 400));

  await auditLogger.userUpdated(
    consumed.userId,
    consumed.userId,
    { action: "email_verified", timestamp: new Date().toISOString() },
    null
  );

  res.json({ success: true, message: "Email verified successfully" });
});

// POST /api/auth/logout
// Ends ALL of the user's sessions (every device) by bumping tokenVersion.
// Idempotent: a token that is already revoked just gets 204 again.
export const logout = catchAsync(async (req, res) => {
  const { userId, tv } = req.tokenPayload;

  const revoked = await User.revokeSessions(userId, tv);

  if (revoked) {
    await logAction({ action: "LOGOUT", entity: "System", entityId: userId, userId, details: {} });
  }

  res.status(204).end();
});

// PUT /api/auth/password
export const changePassword = catchAsync(async (req, res, next) => {
  const { currentPassword, newPassword } = req.validated.body;

  const user = await User.findById(req.user._id);
  if (!user) return next(new AppError("User not found", 404));

  const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
  if (!isPasswordValid) return next(new AppError("Current password is incorrect", 401));

  // Revokes every existing token, including the one used for this request
  const updated = await user.setPassword(newPassword);

  await auditLogger.userUpdated(
    user._id,
    user._id,
    { action: "password_changed", timestamp: new Date().toISOString() },
    user.companyId
  );

  // Fresh token so this client stays signed in; all other sessions must log in again
  res.json({
    success: true,
    message: "Password updated successfully. Other sessions have been signed out.",
    token: generateToken(updated),
  });
});

// PUT /api/auth/users/:userId/password  (admin resets a member's password)
export const adminResetPassword = catchAsync(async (req, res, next) => {
  const { newPassword } = req.validated.body;

  if (req.params.userId === req.user._id.toString()) {
    return next(new AppError("Use PUT /api/auth/password to change your own password", 400));
  }

  const target = await User.findById(req.params.userId);
  if (!target) return next(new AppError("User not found", 404));
  if (!req.user.canManageCompany(target.companyId)) {
    return next(new AppError("You can only reset passwords for members of your own company", 403));
  }

  // Revokes all of the target's tokens; they must log in with the new password
  await target.setPassword(newPassword);

  await auditLogger.userUpdated(
    target._id,
    req.user._id,
    { action: "password_reset_by_admin", timestamp: new Date().toISOString() },
    req.user.companyId
  );

  res.json({ success: true, message: "Password reset. The user's existing sessions have been signed out." });
});
