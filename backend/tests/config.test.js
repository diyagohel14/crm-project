import test from "node:test";
import assert from "node:assert/strict";
import { getAppConfig } from "../utils/env.js";
import { buildInitialFinancialYearPayload, resolveFinancialYearPayload } from "../utils/financialYear.js";
import { DOCUMENT_TYPES } from "../constants/documentTypes.js";

test("getAppConfig provides safe defaults when env values are missing", () => {
  const previousEnv = { ...process.env };

  delete process.env.SESSION_SECRET;
  delete process.env.JWT_SECRET;
  delete process.env.JWT_ACCESS_SECRET;
  delete process.env.JWT_IDLE_TIMEOUT;
  delete process.env.APP_ENCRYPTION_KEY;

  try {
    const config = getAppConfig();
    assert.equal(config.sessionSecret, "25aff6c7be813d87809545b5be1c27c2");
    assert.equal(config.jwtSecret, "c9468946393742e073e6a9ccf5858c09f06696d11588bce5fd521d72c2c0b4dc");
    assert.equal(config.jwtIdleTimeout, "30m");
    assert.match(config.appEncryptionKey, /^[a-f0-9]{64}$/);
  } finally {
    process.env = previousEnv;
  }
});

test("getAppConfig rejects missing production secrets and database credentials", () => {
  const keys = [
    "NODE_ENV", "SESSION_SECRET", "JWT_SECRET", "JWT_ACCESS_SECRET", "APP_ENCRYPTION_KEY",
    "ADMIN_DB_HOST", "ADMIN_DB_NAME", "ADMIN_DB_USER", "ADMIN_DB_PASSWORD",
    "PG_MAINTENANCE_HOST", "PG_MAINTENANCE_USER", "PG_MAINTENANCE_PASSWORD",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

  try {
    process.env.NODE_ENV = "production";
    for (const key of keys) {
      if (key !== "NODE_ENV") delete process.env[key];
    }
    assert.throws(() => getAppConfig(), /SESSION_SECRET/);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("resolveFinancialYearPayload auto-selects the current fiscal year", () => {
  const payload = resolveFinancialYearPayload({}, new Date("2026-08-01"));

  assert.equal(payload.fy_name, "2026-27");
  assert.equal(payload.start_date, "2026-04-01");
  assert.equal(payload.end_date, "2027-03-31");
  assert.equal(payload.is_current, true);
  assert.equal(payload.status, "active");
});

test("buildInitialFinancialYearPayload returns a current active row for a new company", () => {
  const payload = buildInitialFinancialYearPayload({}, new Date("2026-08-01"));

  assert.equal(payload.fy_name, "2026-27");
  assert.equal(payload.start_date, "2026-04-01");
  assert.equal(payload.end_date, "2027-03-31");
  assert.equal(payload.is_current, true);
  assert.equal(payload.status, "active");
  assert.equal(payload.is_deleted, false);
});

test("procurement document series constants match the project flow", () => {
  assert.equal(DOCUMENT_TYPES.REQUISITIONS, 17);
  assert.equal(DOCUMENT_TYPES.GRN, 18);
  assert.equal(DOCUMENT_TYPES.SITE_ISSUE, 19);
});

test("getAppConfig reads a Neon DATABASE_URL and turns SSL on", () => {
  const keys = ["NODE_ENV", "DATABASE_URL", "PG_MAINTENANCE_URL", "PG_MAINTENANCE_DB", "DB_SSL", "SESSION_SECRET", "JWT_ACCESS_SECRET", "JWT_SECRET", "APP_ENCRYPTION_KEY",
    "ADMIN_DB_HOST", "ADMIN_DB_NAME", "ADMIN_DB_USER", "ADMIN_DB_PASSWORD", "PG_MAINTENANCE_HOST", "PG_MAINTENANCE_USER", "PG_MAINTENANCE_PASSWORD"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

  try {
    for (const key of keys) delete process.env[key];
    process.env.NODE_ENV = "production";
    process.env.SESSION_SECRET = "s".repeat(40);
    process.env.JWT_ACCESS_SECRET = "j".repeat(40);
    process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
    process.env.DATABASE_URL = "postgresql://neon_user:p%40ss@ep-test-pooler.ap-southeast-1.aws.neon.tech/crm_backend_db?sslmode=require&channel_binding=require";

    const config = getAppConfig();
    assert.deepEqual(config.adminDb, {
      host: "ep-test-pooler.ap-southeast-1.aws.neon.tech", port: 5432, name: "crm_backend_db", user: "neon_user", password: "p@ss",
    });
    assert.equal(config.maintenanceDb.host, "ep-test-pooler.ap-southeast-1.aws.neon.tech");
    assert.equal(config.maintenanceDb.database, "crm_backend_db");
    assert.deepEqual(config.dbSsl, { rejectUnauthorized: true });
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("getAppConfig keeps local Postgres without SSL", () => {
  const keys = ["NODE_ENV", "DATABASE_URL", "PG_MAINTENANCE_URL", "DB_SSL", "ADMIN_DB_HOST", "PG_MAINTENANCE_HOST"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const config = getAppConfig();
    assert.equal(config.adminDb.host, "localhost");
    assert.equal(config.dbSsl, false);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
