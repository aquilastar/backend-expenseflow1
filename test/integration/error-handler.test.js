/**
 * Global error handler (src/middleware/errorHandler.js), CORS rejections and
 * trust proxy. Error-type mapping is tested on a tiny app that only mounts the
 * handler; JSON parsing, CORS and 404s go through the real app.
 */
import { jest, describe, it, expect, afterEach } from "@jest/globals";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import app from "../../src/app.js";
import config from "../../src/config/env.js";
import errorHandler from "../../src/middleware/errorHandler.js";
import AppError from "../../src/utils/AppError.js";
import User from "../../src/models/user.js";

/** Minimal app whose only route throws `makeError()` into the handler. */
const appThrowing = (makeError) => {
  const testApp = express();
  testApp.get("/boom", async (req, res, next) => {
    try {
      next(await makeError());
    } catch (err) {
      next(err);
    }
  });
  testApp.use(errorHandler);
  return testApp;
};

const hit = (makeError) => request(appThrowing(makeError)).get("/boom");

describe("Global error handler mapping", () => {
  afterEach(() => {
    config.server.isDevelopment = false;
  });

  it("maps AppError to its own status and message", async () => {
    const res = await hit(() => new AppError("Budget not found", 404));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, status: "fail", error: "Budget not found" });
  });

  it("maps a Mongoose ValidationError to 400 with per-field messages", async () => {
    const res = await hit(() => new User({ email: "x@example.com" }).validateSync());

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Validation failed");
    expect(res.body.errors.map((e) => e.field).sort()).toEqual(["firstName", "lastName", "password"]);
    expect(res.body.errors.find((e) => e.field === "password").message).toMatch(/required/);
  });

  it("maps a Mongoose CastError to 400 without a stack", async () => {
    const res = await hit(() => User.findById("not-an-id").exec().catch((e) => e));

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid _id: not-an-id");
    expect(res.body.stack).toBeUndefined();
  });

  it("maps a real duplicate key error to 409 naming only the field", async () => {
    await User.init(); // make sure the unique email index exists
    const doc = { email: "dupe@example.com", password: "x", firstName: "A", lastName: "B" };
    await User.create(doc);

    const res = await hit(() => User.create(doc).catch((e) => e));

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Duplicate value for field: email");
    expect(JSON.stringify(res.body)).not.toContain("dupe@example.com");
  });

  it("maps unknown errors to a generic 500 outside development", async () => {
    const res = await hit(() => new Error("secret internal detail"));

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ success: false, status: "error", error: "Internal server error" });
  });

  it("includes message and stack for unknown errors in development", async () => {
    config.server.isDevelopment = true;

    const res = await hit(() => new Error("secret internal detail"));

    expect(res.status).toBe(500);
    expect(res.body.details).toBe("secret internal detail");
    expect(res.body.stack).toContain("secret internal detail");
  });

  it("hands off to Express instead of responding twice when headers were already sent", () => {
    const err = new Error("late failure");
    const res = { headersSent: true, status: jest.fn(), json: jest.fn() };
    const next = jest.fn();

    errorHandler(err, {}, res, next);

    expect(next).toHaveBeenCalledWith(err);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });
});

describe("Errors through the real app", () => {
  it("answers malformed JSON with 400 Invalid JSON payload", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send('{"email": "a@b.co",');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, status: "fail", error: "Invalid JSON payload" });
  });

  it("answers a malformed ObjectId on a protected route with 400, not 500", async () => {
    const user = await User.create({
      email: "admin@example.com",
      password: "x",
      firstName: "A",
      lastName: "B",
      globalRole: "admin",
      companyId: new mongoose.Types.ObjectId(),
    });
    const { tokenFor } = await import("../helpers/factories.js");

    const res = await request(app)
      .get("/api/budgets/not-an-id")
      .set("Authorization", `Bearer ${tokenFor(user)}`);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid _id: not-an-id");
  });
});

describe("CORS", () => {
  const allowed = config.frontend.corsOrigins[0];

  it("rejects a disallowed origin with 403 through the error handler", async () => {
    const res = await request(app).get("/").set("Origin", "https://evil.example");

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      success: false,
      status: "fail",
      error: "Access denied - CORS policy violation",
    });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("allows a whitelisted origin and sets the CORS header", async () => {
    const res = await request(app).get("/").set("Origin", allowed);

    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(allowed);
  });

  it("keeps CORS headers on error responses for allowed origins", async () => {
    const res = await request(app).get("/no-such-route").set("Origin", allowed);

    expect(res.status).toBe(404);
    expect(res.headers["access-control-allow-origin"]).toBe(allowed);
  });

  it("answers an allowed preflight request unchanged", async () => {
    const res = await request(app)
      .options("/api/auth/login")
      .set("Origin", allowed)
      .set("Access-Control-Request-Method", "POST");

    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe(allowed);
    expect(res.headers["access-control-allow-methods"]).toContain("POST");
  });

  it("rejects a preflight request from a disallowed origin with 403", async () => {
    const res = await request(app)
      .options("/api/auth/login")
      .set("Origin", "https://evil.example")
      .set("Access-Control-Request-Method", "POST");

    expect(res.status).toBe(403);
  });

  it("still allows requests without an Origin header (curl, mobile apps)", async () => {
    const res = await request(app).get("/");

    expect(res.status).toBe(200);
  });
});

describe("trust proxy", () => {
  it("does not trust X-Forwarded-For by default", async () => {
    expect(app.get("trust proxy")).toBe(false);

    const probe = express();
    probe.set("trust proxy", app.get("trust proxy"));
    probe.get("/ip", (req, res) => res.json({ ip: req.ip }));

    const res = await request(probe).get("/ip").set("X-Forwarded-For", "6.6.6.6");

    expect(res.body.ip).not.toBe("6.6.6.6");
  });
});
