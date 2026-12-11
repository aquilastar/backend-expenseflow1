/**
 * Index migration: make the database's Expense and AuditLog indexes match the
 * ones declared in the Mongoose schemas (src/models/*.js).
 *
 *   node scripts/addExpenseIndexes.js           # show what would change (default)
 *   node scripts/addExpenseIndexes.js --apply   # create missing + drop extra indexes
 *
 * Mongoose creates declared indexes on startup but never drops old ones, so
 * indexes removed from a schema keep slowing down writes until this runs. Current
 * changes for Expense:
 *   + { companyId: 1, status: 1, date: -1 }   budget spending (equality, equality, range)
 *   - { companyId: 1, status: 1 }             prefix of the index above
 *   - { userId: 1, date: -1 }                 no query filters userId without companyId
 * plus any extra indexes an older version of this script created by hand.
 * Building an index on a large collection takes time; run it in a quiet period.
 */

import mongoose from "mongoose";
import Expense from "../src/models/expense.js";
import AuditLog from "../src/models/auditLog.js";
import config from "../src/config/env.js";

const apply = process.argv.includes("--apply");

async function syncIndexes() {
  try {
    if (!config.mongodb.uri) throw new Error("MONGODB_URI is not set");

    await mongoose.connect(config.mongodb.uri, { serverSelectionTimeoutMS: 8000 });
    const { host, name } = mongoose.connection;
    console.log(`📊 Index sync — database "${name}" on ${host} (${apply ? "APPLY" : "dry run"})\n`);

    for (const Model of [Expense, AuditLog]) {
      const { toCreate, toDrop } = await Model.diffIndexes();
      console.log(`${Model.modelName}:`);
      toCreate.forEach((spec) => console.log(`  + create ${JSON.stringify(spec)}`));
      toDrop.forEach((idx) => console.log(`  - drop   ${typeof idx === "string" ? idx : JSON.stringify(idx)}`));
      if (toCreate.length === 0 && toDrop.length === 0) console.log("  (already in sync)");

      if (apply) {
        await Model.syncIndexes();
        console.log("  ✅ synced");
      }
      console.log();
    }

    if (!apply) console.log("Nothing changed. Re-run with --apply to make these changes.");

    await mongoose.connection.close();
    process.exit(0);
  } catch (error) {
    console.error("❌ Index sync failed:", error.message);
    process.exit(1);
  }
}

syncIndexes();
