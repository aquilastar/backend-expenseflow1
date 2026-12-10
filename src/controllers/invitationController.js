// backend/src/controllers/invitationController.js
import mongoose from "mongoose";
import User from "../models/user.js";
import Company from "../models/company.js";
import Invitation, { RESEND_COOLDOWN_MS } from "../models/invitation.js";
import { auditLogger } from "../utils/auditLogger.js";
import { sendInvitationEmail } from "../utils/emailService.js";
import { isEmailEnabled } from "../utils/email.js";
import catchAsync from "../utils/catchAsync.js";
import AppError from "../utils/AppError.js";

const RESENDABLE_STATUSES = ["pending", "expired"];

const emailInvitation = async (invitation, token, inviter) => {
  const company = await Company.findById(invitation.companyId);
  return sendInvitationEmail(
    invitation.email,
    token,
    `${inviter.firstName} ${inviter.lastName}`,
    company?.name || "ExpenseFlow"
  );
};

// POST /api/invitations/send
export const sendInvitation = catchAsync(async (req, res, next) => {
  const { email, message } = req.body;

  if (!email || typeof email !== "string") return next(new AppError("Email is required", 400));
  if (!req.user.companyId) return next(new AppError("You must create a company first", 400));

  const existingUser = await User.findOne({ email: email.toLowerCase() });
  if (existingUser) return next(new AppError("User with this email already exists", 400));

  const existingInvitation = await Invitation.findPendingByEmail(email, req.user.companyId);
  if (existingInvitation) {
    return next(new AppError("Invitation already sent to this email. Use resend instead.", 400));
  }

  // Raw token stays in memory; only its hash is stored
  const { token, tokenHash, expiresAt } = Invitation.newToken();

  const invitation = await Invitation.create({
    email: email.toLowerCase(),
    companyId: req.user.companyId,
    invitedBy: req.user._id,
    role: "manager",
    message,
    tokenHash,
    expiresAt,
    lastSentAt: new Date(),
  });

  await auditLogger.invitationSent(
    invitation._id,
    req.user._id,
    { email: invitation.email, role: invitation.role, expiresAt: invitation.expiresAt },
    req.user.companyId
  );

  let emailSent = false;
  try {
    emailSent = (await emailInvitation(invitation, token, req.user)).success === true;
  } catch (emailError) {
    console.error("Failed to send invitation email (non-blocking):", emailError);
  }

  console.log("📧 Invitation created:", { email: invitation.email, companyId: invitation.companyId, emailSent });

  res.status(201).json({
    success: true,
    message: emailSent ? "Invitation sent successfully" : "Invitation created, but the email could not be sent",
    emailSent,
    invitation: {
      id: invitation._id,
      email: invitation.email,
      expiresAt: invitation.expiresAt,
      invitationLink: Invitation.linkFor(token),
    },
  });
});

// GET /api/invitations
export const getInvitations = catchAsync(async (req, res) => {
  if (!req.user.companyId) {
    return res.json({ success: true, invitations: [] });
  }

  const invitations = await Invitation.findByCompany(req.user.companyId);

  res.json({ success: true, invitations, count: invitations.length });
});

// GET /api/invitations/verify/:token
export const verifyInvitation = catchAsync(async (req, res, next) => {
  const { token } = req.params;

  const invitation = await Invitation.findActiveByToken(token)
    .populate("companyId", "name industry logo")
    .populate("invitedBy", "firstName lastName email");

  if (!invitation) return next(new AppError("Invalid or expired invitation", 404));

  res.json({
    success: true,
    invitation: {
      email: invitation.email,
      role: invitation.role,
      company: invitation.companyId,
      invitedBy: invitation.invitedBy,
      expiresAt: invitation.expiresAt,
      message: invitation.message,
    },
  });
});

/**
 * POST /api/invitations/resend/:id
 *
 * Rotates the token (the old link stops working) and renews the expiry on the
 * SAME invitation record. Order: claim → send → commit.
 *  1. Atomically claim the resend slot (sets lastSentAt; enforces the cooldown
 *     and stops two admins resending at once).
 *  2. Email the NEW link. If email is configured and sending fails, release the
 *     claim and change nothing — the previous link keeps working (502).
 *  3. Atomically swap in the new token hash + expiry, only if the invitation is
 *     still pending with the old hash.
 */
export const resendInvitation = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  const invitation = await Invitation.findById(id);
  if (!invitation) return next(new AppError("Invitation not found", 404));

  if (invitation.companyId.toString() !== req.user.companyId?.toString()) {
    return next(new AppError("Access denied", 403));
  }

  if (!RESENDABLE_STATUSES.includes(invitation.status)) {
    return next(new AppError(`Cannot resend an invitation that is ${invitation.status}`, 409));
  }

  const now = new Date();
  const cooldownEdge = new Date(now.getTime() - RESEND_COOLDOWN_MS);
  if (invitation.lastSentAt && invitation.lastSentAt > cooldownEdge) {
    return next(new AppError("This invitation was sent less than a minute ago. Please wait before resending.", 429));
  }

  const base = {
    _id: invitation._id,
    companyId: invitation.companyId,
    tokenHash: invitation.tokenHash,
    status: invitation.status,
  };

  // 1. Claim
  const claimed = await Invitation.findOneAndUpdate(
    {
      ...base,
      $or: [
        { lastSentAt: null },
        { lastSentAt: mongoose.trusted({ $lte: cooldownEdge }) },
      ],
    },
    { $set: { lastSentAt: now } },
  );
  if (!claimed) {
    return next(new AppError("This invitation was just resent or changed by another request", 409));
  }

  // 2. Send
  const { token, tokenHash, expiresAt } = Invitation.newToken();
  let emailSent = false;
  if (isEmailEnabled()) {
    let result;
    try {
      result = await emailInvitation(invitation, token, req.user);
    } catch (error) {
      result = { success: false, error: error.message };
    }

    if (!result?.success) {
      await Invitation.updateOne({ ...base, lastSentAt: now }, { $set: { lastSentAt: invitation.lastSentAt } });
      return next(new AppError("Could not send the invitation email. The previous link is still valid.", 502));
    }
    emailSent = true;
  }

  // 3. Commit the rotation
  const rotated = await Invitation.findOneAndUpdate(
    base,
    { $set: { tokenHash, expiresAt, status: "pending", lastSentAt: now }, $inc: { resendCount: 1 } },
    { new: true },
  );
  if (!rotated) {
    return next(new AppError("Invitation was accepted or revoked while resending", 409));
  }

  await auditLogger.invitationSent(
    rotated._id,
    req.user._id,
    { email: rotated.email, role: rotated.role, action: "resent", resendCount: rotated.resendCount, expiresAt: rotated.expiresAt },
    req.user.companyId
  );

  console.log("📧 Invitation resent:", { email: rotated.email, resendCount: rotated.resendCount, emailSent });

  res.json({
    success: true,
    message: emailSent ? "Invitation resent successfully" : "New invitation link created, but email is not configured",
    emailSent,
    invitation: {
      id: rotated._id,
      email: rotated.email,
      expiresAt: rotated.expiresAt,
      resendCount: rotated.resendCount,
      invitationLink: Invitation.linkFor(token),
    },
  });
});

// POST /api/invitations/revoke/:id
export const revokeInvitation = catchAsync(async (req, res, next) => {
  const { id } = req.params;

  const invitation = await Invitation.findById(id);
  if (!invitation) return next(new AppError("Invitation not found", 404));

  if (invitation.companyId.toString() !== req.user.companyId?.toString()) {
    return next(new AppError("Access denied", 403));
  }

  if (!RESENDABLE_STATUSES.includes(invitation.status)) {
    return next(new AppError(`Cannot revoke an invitation that is ${invitation.status}`, 409));
  }

  await invitation.revoke();

  await auditLogger.invitationRevoked(invitation._id, req.user._id, req.user.companyId);

  res.json({ success: true, message: "Invitation revoked successfully" });
});

// DELETE /api/invitations/managers/:managerId
export const removeManager = catchAsync(async (req, res, next) => {
  const { managerId } = req.params;

  const manager = await User.findById(managerId);
  if (!manager) return next(new AppError("Manager not found", 404));

  if (manager.companyId?.toString() !== req.user.companyId?.toString()) {
    return next(new AppError("Access denied", 403));
  }

  if (manager.globalRole !== "manager") {
    return next(new AppError("Can only remove managers", 400));
  }

  const company = await Company.findById(req.user.companyId);
  if (company) await company.removeManager(managerId);

  await manager.removeFromCompany();

  await auditLogger.userUpdated(
    manager._id,
    req.user._id,
    { action: "removed_from_company", companyId: req.user.companyId },
    req.user.companyId
  );

  res.json({ success: true, message: "Manager removed from company" });
});
