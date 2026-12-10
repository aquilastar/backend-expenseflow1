/**
 * Receipts: server-generated unique file ids, atomic per-expense limit with
 * storage rollback, and private (signed, short-lived) links behind an
 * authenticated, tenant-scoped endpoint. Cloudinary is mocked — no network.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";

let uploadGate = null; // when set, uploads wait for it (used by the race test)

jest.unstable_mockModule("../../src/utils/cloudinary.js", () => ({
  uploadReceiptToCloudinary: jest.fn(async (buffer, fileId, companyId, expenseId) => {
    if (uploadGate) await uploadGate();
    return {
      publicId: `expenses/${companyId}/${expenseId}/${fileId}`,
      format: "png",
      size: buffer.length,
      resourceType: "image",
      deliveryType: "authenticated",
    };
  }),
  deleteReceiptFromCloudinary: jest.fn(async () => ({ success: true })),
  getReceiptDownloadUrl: jest.fn((receipt) => ({
    url: `https://api.cloudinary.example/download?public_id=${receipt.cloudinaryId}&signature=sig`,
    expiresAt: new Date(Date.now() + 300 * 1000),
  })),
  RECEIPT_URL_TTL_SECONDS: 300,
  default: {},
}));

const cloud = await import("../../src/utils/cloudinary.js");
const { default: app } = await import("../../src/app.js");
const { default: Expense, MAX_RECEIPTS } = await import("../../src/models/expense.js");
const { default: errorHandler } = await import("../../src/middleware/errorHandler.js");
const { authHeader, createCompanyWithAdmin, createMember, createExpense } = await import(
  "../helpers/factories.js"
);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STORAGE_FIELDS = ["fileUrl", "thumbnailUrl", "cloudinaryId", "deliveryType", "resourceType", "format"];

const png = (name = "receipt.png") => [Buffer.from("fake png bytes"), { filename: name, contentType: "image/png" }];

const upload = (expense, user, names) => {
  const req = request(app).post(`/api/expenses/${expense._id}/receipts`).set(authHeader(user));
  for (const name of names) req.attach("receipts", ...png(name));
  return req;
};

const storedReceipt = (n) => ({
  fileId: `00000000-0000-4000-8000-00000000000${n}`,
  fileName: `r${n}.png`,
  fileType: "image",
  cloudinaryId: `expenses/x/y/${n}`,
  deliveryType: "authenticated",
  size: 10,
});

describe("Receipts", () => {
  let a, member, expense;

  beforeEach(async () => {
    uploadGate = null;
    a = await createCompanyWithAdmin("Alpha");
    member = await createMember(a.company);
    expense = await createExpense(a.company, member);
  });

  describe("unique file ids", () => {
    it("stores each upload under a server-generated UUID, keeping the client name as metadata", async () => {
      const res = await upload(expense, member, ["my receipt.png", "my receipt.png"]);

      expect(res.status).toBe(200);
      const [first, second] = res.body.receipts;
      expect(first.fileId).toMatch(UUID_RE);
      expect(second.fileId).toMatch(UUID_RE);
      expect(first.fileId).not.toBe(second.fileId);
      expect(first.fileName).toBe("my_receipt.png");

      // storage path uses the UUID, never the client filename
      const [, fileIdArg] = cloud.uploadReceiptToCloudinary.mock.calls[0];
      expect(fileIdArg).toBe(first.fileId);
      const stored = await Expense.findById(expense._id);
      expect(stored.receipts[0].cloudinaryId.endsWith(first.fileId)).toBe(true);
      expect(stored.receipts[0].deliveryType).toBe("authenticated");
    });

    it("rejects a duplicate fileId at the database level and maps it to 409", async () => {
      await Expense.init(); // ensure the unique receipts.fileId index exists
      await Expense.pushReceipts(expense._id, a.company._id, [storedReceipt(1)]);
      const other = await createExpense(a.company, member);

      const error = await Expense.pushReceipts(other._id, a.company._id, [storedReceipt(1)]).catch((e) => e);

      expect(error.code).toBe(11000);
      const res = { headersSent: false, status: jest.fn().mockReturnThis(), json: jest.fn() };
      errorHandler(error, {}, res, jest.fn());
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json.mock.calls[0][0].error).toBe("Duplicate value for field: receipts.fileId");
    });

    it("lets many expenses have no receipts (partial unique index)", async () => {
      await Expense.init();
      await expect(createExpense(a.company, member)).resolves.toBeDefined();
      await expect(createExpense(a.company, member)).resolves.toBeDefined();
    });
  });

  describe("atomic upload limit", () => {
    it(`refuses uploads beyond ${MAX_RECEIPTS} receipts`, async () => {
      await upload(expense, member, ["1.png", "2.png", "3.png", "4.png"]);

      const res = await upload(expense, member, ["5.png", "6.png"]);

      expect(res.status).toBe(409);
      expect((await Expense.findById(expense._id)).receipts).toHaveLength(4);
    });

    it("two concurrent uploads that each fit alone: one wins, the loser's files are rolled back", async () => {
      await Expense.pushReceipts(expense._id, a.company._id, [storedReceipt(1), storedReceipt(2), storedReceipt(3)]);

      // Hold every upload until both requests have started uploading, so both
      // have already passed the early capacity check (3 + 2 <= 5).
      let started = 0;
      let release;
      const bothStarted = new Promise((resolve) => (release = resolve));
      uploadGate = async () => {
        started += 1;
        if (started >= 2) release();
        await bothStarted;
      };

      const results = await Promise.all([
        upload(expense, member, ["a1.png", "a2.png"]),
        upload(expense, member, ["b1.png", "b2.png"]),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const stored = await Expense.findById(expense._id);
      expect(stored.receipts).toHaveLength(5);

      // the losing request deleted exactly its own two uploaded files
      const loser = results.find((r) => r.status === 409);
      expect(loser.body.error).toMatch(/Receipt limit/);
      expect(cloud.deleteReceiptFromCloudinary).toHaveBeenCalledTimes(2);
      const keptIds = new Set(stored.receipts.map((r) => r.cloudinaryId));
      for (const [publicId] of cloud.deleteReceiptFromCloudinary.mock.calls) {
        expect(keptIds.has(publicId)).toBe(false);
      }
    });

    it("pushReceipts itself never exceeds the limit under concurrency", async () => {
      await Expense.pushReceipts(expense._id, a.company._id, [1, 2, 3, 4].map(storedReceipt));

      const results = await Promise.all([
        Expense.pushReceipts(expense._id, a.company._id, [storedReceipt(5)]),
        Expense.pushReceipts(expense._id, a.company._id, [storedReceipt(6)]),
      ]);

      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await Expense.findById(expense._id)).receipts).toHaveLength(MAX_RECEIPTS);
    });

    it("refuses receipt uploads and deletions on approved expenses", async () => {
      const res1 = await upload(expense, member, ["1.png"]);
      const receiptId = res1.body.receipts[0]._id;
      await request(app).post(`/api/expenses/${expense._id}/approve`).set(authHeader(a.admin));
      cloud.uploadReceiptToCloudinary.mockClear();

      const add = await upload(expense, member, ["2.png"]);
      const del = await request(app)
        .delete(`/api/expenses/${expense._id}/receipts/${receiptId}`)
        .set(authHeader(member));

      expect(add.status).toBe(409);
      expect(del.status).toBe(409);
      expect(cloud.uploadReceiptToCloudinary).not.toHaveBeenCalled();
      expect((await Expense.findById(expense._id)).receipts).toHaveLength(1);
    });
  });

  describe("upload middleware limits", () => {
    it("rejects files over 5MB with 413", async () => {
      const res = await request(app)
        .post(`/api/expenses/${expense._id}/receipts`)
        .set(authHeader(member))
        .attach("receipts", Buffer.alloc(5 * 1024 * 1024 + 1), { filename: "big.png", contentType: "image/png" });

      expect(res.status).toBe(413);
    });

    it("rejects disallowed file types with 400", async () => {
      const res = await request(app)
        .post(`/api/expenses/${expense._id}/receipts`)
        .set(authHeader(member))
        .attach("receipts", Buffer.from("MZ"), { filename: "virus.exe", contentType: "application/x-msdownload" });

      expect(res.status).toBe(400);
      expect(cloud.uploadReceiptToCloudinary).not.toHaveBeenCalled();
    });
  });

  describe("private links", () => {
    let receipt;

    beforeEach(async () => {
      const res = await upload(expense, member, ["receipt.png"]);
      receipt = res.body.receipts[0];
    });

    it("never returns storage locations in expense or upload responses", async () => {
      const res = await request(app).get(`/api/expenses/${expense._id}`).set(authHeader(a.admin));

      expect(res.status).toBe(200);
      for (const field of STORAGE_FIELDS) {
        expect(res.body.expense.receipts[0]).not.toHaveProperty(field);
        expect(receipt).not.toHaveProperty(field);
      }
      expect(JSON.stringify(res.body)).not.toContain("expenses/");
    });

    it("denies unauthenticated access", async () => {
      const res = await request(app).get(`/api/expenses/${expense._id}/receipts/${receipt._id}`);

      expect(res.status).toBe(401);
      expect(res.body.url).toBeUndefined();
    });

    it("denies access from another company", async () => {
      const b = await createCompanyWithAdmin("Beta");

      const res = await request(app)
        .get(`/api/expenses/${expense._id}/receipts/${receipt.fileId}`)
        .set(authHeader(b.admin));

      expect(res.status).toBe(403);
      expect(res.body.url).toBeUndefined();
      expect(cloud.getReceiptDownloadUrl).not.toHaveBeenCalled();
    });

    it.each(["_id", "fileId"])("gives the company a short-lived signed link (lookup by %s)", async (key) => {
      const res = await request(app)
        .get(`/api/expenses/${expense._id}/receipts/${receipt[key]}`)
        .set(authHeader(a.admin));

      expect(res.status).toBe(200);
      expect(res.body.url).toContain("signature=");
      expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
      expect(res.body.receipt.fileId).toBe(receipt.fileId);
      expect(res.body.receipt).not.toHaveProperty("cloudinaryId");
    });

    it("deletes a receipt: database first, then the private file", async () => {
      const res = await request(app)
        .delete(`/api/expenses/${expense._id}/receipts/${receipt._id}`)
        .set(authHeader(member));

      expect(res.status).toBe(200);
      expect(res.body.totalReceipts).toBe(0);
      expect(cloud.deleteReceiptFromCloudinary).toHaveBeenCalledWith(
        expect.stringContaining(receipt.fileId),
        { type: "authenticated", resourceType: "image" },
      );
    });
  });
});
