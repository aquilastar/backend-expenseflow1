/**
 * Session revocation via User.tokenVersion: JWTs carry `tv`; logout and every
 * password change bump the version atomically, so all earlier tokens get 401.
 */
import { describe, it, expect, beforeEach } from "@jest/globals";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../../src/app.js";
import User from "../../src/models/user.js";
import { TEST_PASSWORD, createCompanyWithAdmin, createMember } from "../helpers/factories.js";

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const profile = (token) => request(app).get("/api/auth/profile").set(bearer(token));
const logout = (token) => request(app).post("/api/auth/logout").set(bearer(token));
const login = async (email, password = TEST_PASSWORD) => {
  const res = await request(app).post("/api/auth/login").send({ email, password });
  expect(res.status).toBe(200);
  return res.body.token;
};
const versionOf = async (user) => (await User.findById(user._id)).tokenVersion;

describe("Session revocation (tokenVersion)", () => {
  let a, alice, bob;

  beforeEach(async () => {
    a = await createCompanyWithAdmin("Alpha");
    alice = await createMember(a.company);
    bob = await createMember(a.company);
  });

  it("embeds the current tokenVersion as `tv` in issued tokens", async () => {
    await User.updateOne({ _id: alice._id }, { tokenVersion: 7 });

    const token = await login(alice.email);

    expect(jwt.decode(token).tv).toBe(7);
  });

  describe("logout", () => {
    it("rejects a token issued before logout; a fresh login works", async () => {
      const token = await login(alice.email);
      expect((await profile(token)).status).toBe(200);

      const res = await logout(token);

      expect(res.status).toBe(204);
      const after = await profile(token);
      expect(after.status).toBe(401);
      expect(after.body.error).toBe("Your session has expired. Please log in again.");
      expect((await profile(await login(alice.email))).status).toBe(200);
    });

    it("ends every session of the user (all devices)", async () => {
      const laptop = await login(alice.email);
      const phone = await login(alice.email);

      await logout(laptop);

      expect((await profile(phone)).status).toBe(401);
    });

    it("is idempotent: logging out twice with the same token is safe and bumps once", async () => {
      const token = await login(alice.email);

      const first = await logout(token);
      const second = await logout(token);

      expect([first.status, second.status]).toEqual([204, 204]);
      expect(await versionOf(alice)).toBe(1);
    });

    it("concurrent logouts with the same token bump the version exactly once", async () => {
      const token = await login(alice.email);

      const results = await Promise.all([logout(token), logout(token), logout(token)]);

      expect(results.map((r) => r.status)).toEqual([204, 204, 204]);
      expect(await versionOf(alice)).toBe(1);
    });

    it.each([
      ["no Authorization header", {}],
      ["a malformed token", bearer("not-a-jwt")],
      ["a token signed with another secret", bearer(jwt.sign({ userId: "507f1f77bcf86cd799439011", tv: 0 }, "wrong-secret"))],
    ])("returns 401 for %s", async (_name, headers) => {
      const res = await request(app).post("/api/auth/logout").set(headers);

      expect(res.status).toBe(401);
      expect(await versionOf(alice)).toBe(0);
    });
  });

  describe("password change", () => {
    it("invalidates every pre-existing token; the response token and a new login work", async () => {
      const t1 = await login(alice.email);
      const t2 = await login(alice.email);

      const res = await request(app)
        .put("/api/auth/password")
        .set(bearer(t1))
        .send({ currentPassword: TEST_PASSWORD, newPassword: "NewPassword456" });

      expect(res.status).toBe(200);
      expect((await profile(t1)).status).toBe(401); // the token used for the change
      expect((await profile(t2)).status).toBe(401);
      expect((await profile(res.body.token)).status).toBe(200); // fresh token in the response
      expect(jwt.decode(res.body.token).tv).toBe(1);
      expect((await profile(await login(alice.email, "NewPassword456"))).status).toBe(200);

      const oldPassword = await request(app).post("/api/auth/login").send({ email: alice.email, password: TEST_PASSWORD });
      expect(oldPassword.status).toBe(401);
    });

    it("bumps the version atomically with the new password hash", async () => {
      const user = await User.findById(alice._id);
      const before = user.password;

      const updated = await user.setPassword("NewPassword456");

      expect(updated.tokenVersion).toBe(1);
      expect(updated.password).not.toBe(before);
      expect(updated.passwordChangedAt).toBeInstanceOf(Date);
    });

    it("concurrent password changes don't lose an increment", async () => {
      const [u1, u2] = await Promise.all([User.findById(alice._id), User.findById(alice._id)]);

      await Promise.all([u1.setPassword("FirstPassword1"), u2.setPassword("SecondPassword2")]);

      expect(await versionOf(alice)).toBe(2);
    });

    it("admin reset revokes the target's tokens but not the admin's", async () => {
      const aliceToken = await login(alice.email);
      const adminToken = await login(a.admin.email);

      const res = await request(app)
        .put(`/api/auth/users/${alice._id}/password`)
        .set(bearer(adminToken))
        .send({ newPassword: "ResetPassword789" });

      expect(res.status).toBe(200);
      expect((await profile(aliceToken)).status).toBe(401);
      expect((await profile(adminToken)).status).toBe(200);
      expect((await profile(await login(alice.email, "ResetPassword789"))).status).toBe(200);
    });
  });

  describe("isolation between users", () => {
    it("user B's logout and password change don't affect user A's token", async () => {
      const aliceToken = await login(alice.email);
      const bobToken = await login(bob.email);

      await logout(bobToken);
      const bobAgain = await login(bob.email);
      await request(app)
        .put("/api/auth/password")
        .set(bearer(bobAgain))
        .send({ currentPassword: TEST_PASSWORD, newPassword: "BobsNewPassword1" });

      expect((await profile(aliceToken)).status).toBe(200);
      expect(await versionOf(alice)).toBe(0);
      expect(await versionOf(bob)).toBe(2);
      expect((await User.findById(alice._id)).companyId.toString()).toBe(a.company._id.toString());
    });
  });

  describe("legacy tokens (issued before `tv` existed)", () => {
    const legacyToken = (user) => jwt.sign({ userId: user._id }, process.env.JWT_SECRET, { expiresIn: "1h" });

    it("work while the user's version is still 0", async () => {
      expect((await profile(legacyToken(alice))).status).toBe(200);
    });

    it("work for users whose document has no tokenVersion field at all", async () => {
      await User.collection.updateOne({ _id: alice._id }, { $unset: { tokenVersion: "" } });

      expect((await profile(legacyToken(alice))).status).toBe(200);
    });

    it("are rejected once the version is bumped by logout", async () => {
      await User.collection.updateOne({ _id: alice._id }, { $unset: { tokenVersion: "" } });
      const token = legacyToken(alice);

      expect((await logout(token)).status).toBe(204);
      expect(await versionOf(alice)).toBe(1);
      expect((await profile(token)).status).toBe(401);
    });
  });

  describe("tokenVersion is never exposed", () => {
    it("is absent from profile, login and company user listings", async () => {
      const token = await login(alice.email);
      const adminToken = await login(a.admin.email);

      const responses = await Promise.all([
        profile(token),
        request(app).post("/api/auth/login").send({ email: alice.email, password: TEST_PASSWORD }),
        request(app).get(`/api/companies/${a.company._id}/users`).set(bearer(adminToken)),
        request(app).get(`/api/companies/${a.company._id}/managers`).set(bearer(adminToken)),
      ]);

      for (const res of responses) {
        expect(res.status).toBe(200);
        expect(JSON.stringify(res.body)).not.toMatch(/tokenVersion|passwordChangedAt|"password"/);
      }
    });
  });

  it("a deleted user's token gets the same 401 as a revoked one", async () => {
    const token = await login(alice.email);
    await User.deleteOne({ _id: alice._id });

    const res = await profile(token);

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("Your session has expired. Please log in again.");
  });
});
