/**
 * Test setup file - runs before every test file (jest setupFilesAfterEnv)
 *
 * - Sets test env vars BEFORE the test file imports src/ (config is read at import time)
 * - Starts an in-memory MongoDB replica set per test file; never touches a real database
 * - Clears all collections after each test so tests stay independent
 */
import { jest, beforeAll, afterAll, afterEach } from "@jest/globals";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

// Set test environment
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret-key-for-testing-only";
// Placeholder only: the real connection URI comes from MongoMemoryServer below
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/never-used";

// Suppress console output during tests unless debugging
if (process.env.DEBUG !== "true") {
  global.console.log = jest.fn();
  global.console.warn = jest.fn();
  global.console.error = jest.fn();
}

let mongoServer;

beforeAll(async () => {
  // Single-node replica set: supports transactions, like Atlas in production
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongoServer.getUri());
}, 60000);

// Clean up after each test
afterEach(async () => {
  jest.clearAllMocks();
  if (mongoose.connection.readyState === 1) {
    const collections = await mongoose.connection.db.collections();
    await Promise.all(collections.map((c) => c.deleteMany({})));
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});
