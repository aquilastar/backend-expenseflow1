// backend/src/services/companyDeletion.js
//
// Cascading, tenant-scoped company deletion (hard delete, the codebase's
// existing convention). What happens to each company-scoped collection:
//
//   expenses     deleted — their receipt files are then removed from storage
//   budgets      deleted
//   invitations  deleted — pending invitation links stop working
//   users        membership removed (companyId/joinedCompanyAt cleared); the
//                accounts themselves are kept and can create/join another company
//   companies    deleted
//   auditlogs    KEPT as the audit trail, plus one "company deleted" entry
//
// Sessions/tokens: none are stored (stateless JWTs), so there is nothing to purge;
// members' tokens keep working but no longer grant access to any company.
//
// Uses a MongoDB transaction when the deployment supports it (replica set /
// Atlas). On a standalone server it falls back to an ordered delete: children
// first, members next, the company document last — each step is idempotent, so
// re-running the cascade after a crash finishes the job.
import mongoose from "mongoose";
import Company from "../models/company.js";
import User from "../models/user.js";
import Invitation from "../models/invitation.js";
import Expense from "../models/expense.js";
import Budget from "../models/budget.js";
import AuditLog from "../models/auditLog.js";
import { deleteReceiptFromCloudinary } from "../utils/cloudinary.js";

const toObjectId = (id) => new mongoose.Types.ObjectId(String(id));

/** True when connected to a replica set or sharded cluster (transactions available). */
export const supportsTransactions = async () => {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  return Boolean(hello.setName || hello.msg === "isdbgrid");
};

const collectReceiptFiles = async (companyId) => {
  const expenses = await Expense.find(
    { companyId, "receipts.0": mongoose.trusted({ $exists: true }) },
    { receipts: 1 },
  ).lean();

  return expenses.flatMap((e) =>
    e.receipts.map((r) => ({
      publicId: r.cloudinaryId,
      type: r.deliveryType,
      resourceType: r.resourceType,
    })),
  );
};

/** Dry run: what a delete would touch, without changing anything. */
export const countCompanyData = async (companyId) => {
  const id = toObjectId(companyId);
  const [company, expenses, budgets, invitations, users, auditLogs, files] = await Promise.all([
    Company.countDocuments({ _id: id }),
    Expense.countDocuments({ companyId: id }),
    Budget.countDocuments({ companyId: id }),
    Invitation.countDocuments({ companyId: id }),
    User.countDocuments({ companyId: id }),
    AuditLog.countDocuments({ companyId: id }),
    collectReceiptFiles(id),
  ]);

  return {
    company,
    expenses,
    budgets,
    invitations,
    usersDetached: users,
    receiptFiles: files.length,
    auditLogsKept: auditLogs,
  };
};

/**
 * Delete a company and everything scoped to it.
 * @param {string|ObjectId} companyId
 * @param {{ useTransaction?: boolean }} [options] force the transaction or the
 *        ordered fallback; by default it is detected from the deployment
 * @returns {Promise<{transaction: boolean, deleted: object, files: object}>}
 */
export const deleteCompanyCascade = async (companyId, options = {}) => {
  const id = toObjectId(companyId);

  // Collected before the delete so the files can be removed once the data is gone
  const files = await collectReceiptFiles(id);

  const run = async (session) => {
    const opts = session ? { session } : {};
    // Order matters for the non-transactional fallback: the company document is
    // removed last so a half-finished cascade can be re-run.
    const invitations = await Invitation.deleteMany({ companyId: id }, opts);
    const budgets = await Budget.deleteMany({ companyId: id }, opts);
    const expenses = await Expense.deleteMany({ companyId: id }, opts);
    const users = await User.updateMany(
      { companyId: id },
      { $set: { companyId: null, joinedCompanyAt: null } },
      opts,
    );
    const company = await Company.deleteOne({ _id: id }, opts);

    return {
      company: company.deletedCount,
      expenses: expenses.deletedCount,
      budgets: budgets.deletedCount,
      invitations: invitations.deletedCount,
      usersDetached: users.modifiedCount,
    };
  };

  const transaction = options.useTransaction ?? (await supportsTransactions());

  let deleted;
  if (transaction) {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        deleted = await run(session);
      });
    } finally {
      await session.endSession();
    }
  } else {
    deleted = await run(null);
  }

  // Storage cleanup is best-effort: a missing/failed file never undoes the delete
  const fileResults = await Promise.all(
    files.map(async (file) => {
      const result = await deleteReceiptFromCloudinary(file.publicId, {
        type: file.type,
        resourceType: file.resourceType,
      });
      if (!result.success) {
        console.warn(`⚠️  Receipt file not removed during company delete: ${file.publicId} (${result.message})`);
      }
      return result.success;
    }),
  );

  return {
    transaction,
    deleted,
    files: {
      deleted: fileResults.filter(Boolean).length,
      failed: fileResults.filter((ok) => !ok).length,
    },
  };
};
