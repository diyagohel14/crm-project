import test from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { requireAuth, requireRole } from "../middleware/authMiddleware.js";
import { requireAdmin } from "../middleware/adminMiddleware.js";
import { getAppConfig } from "../utils/env.js";
import { revokeToken } from "../utils/tokenRevocation.js";
import { adminPool } from "../config/adminDb.js";

const { jwtSecret } = getAppConfig();

function responseMock() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function requestMock(token) {
  return {
    get(name) {
      return name === "authorization" ? (token ? `Bearer ${token}` : undefined) : undefined;
    },
    session: { existing: true },
  };
}

async function withSessionRows(rows, callback) {
  const originalQuery = adminPool.query;
  adminPool.query = async (query, values) => {
    assert.match(query, /UPDATE auth_sessions/);
    assert.equal(values[2], "30m");
    return { rows };
  };
  try {
    return await callback();
  } finally {
    adminPool.query = originalQuery;
  }
}

test("requireAuth rejects missing and invalid bearer tokens", async () => {
  const missingResponse = responseMock();
  await requireAuth(requestMock(), missingResponse, () => assert.fail("next should not run"));
  assert.equal(missingResponse.statusCode, 401);

  const invalidResponse = responseMock();
  await requireAuth(requestMock("invalid"), invalidResponse, () => assert.fail("next should not run"));
  assert.deepEqual(invalidResponse.body, { error: "Invalid token" });
});

test("requireAuth attaches verified active user and protects session user", async () => {
  const token = jwt.sign({
    userId: 7,
    companyId: 3,
    jti: `auth-${Date.now()}`,
    iat: Math.floor(Date.now() / 1000) - 3600,
  }, jwtSecret);
  const req = requestMock(token);
  let called = false;
  req.companyPool = { query: async () => ({ rows: [{ "?column?": 1 }] }) };
  await withSessionRows([{ session_id: "active" }], async () => {
    await requireAuth(req, responseMock(), () => { called = true; });
  });
  assert.equal(called, true);
  assert.equal(req.user.userId, 7);
  assert.equal(req.session.user.userId, 7);
  assert.equal(jwt.decode(token).exp, undefined);
});

test("requireAuth rejects inactive tenant users", async () => {
  const token = jwt.sign({ userId: 7, companyId: 3, jti: `inactive-${Date.now()}` }, jwtSecret);
  const req = requestMock(token);
  req.companyPool = { query: async () => ({ rows: [] }) };
  const response = responseMock();
  await withSessionRows([{ session_id: "active" }], async () => {
    await requireAuth(req, response, () => assert.fail("next should not run"));
  });
  assert.deepEqual(response.body, { error: "User account is inactive" });
});

test("requireAuth rejects sessions inactive past the configured timeout", async () => {
  const token = jwt.sign({ userId: 7, companyId: 3, jti: `idle-${Date.now()}` }, jwtSecret);
  const response = responseMock();
  await withSessionRows([], async () => {
    await requireAuth(requestMock(token), response, () => assert.fail("next should not run"));
  });
  assert.deepEqual(response.body, { error: "Session expired due to inactivity" });
});

test("requireAuth rejects revoked tokens", async () => {
  const tokenId = `revoked-${Date.now()}`;
  const token = jwt.sign({ jti: tokenId }, jwtSecret);
  revokeToken(tokenId, Math.floor(Date.now() / 1000) + 60);
  const response = responseMock();
  await requireAuth(requestMock(token), response, () => assert.fail("next should not run"));
  assert.deepEqual(response.body, { error: "Token has been logged out" });
});

test("requireAdmin accepts only admin tokens", async () => {
  const companyToken = jwt.sign({ tokenType: "company" }, jwtSecret);
  const response = responseMock();
  await requireAdmin(requestMock(companyToken), response, () => assert.fail("next should not run"));
  assert.deepEqual(response.body, { error: "Invalid admin token" });

  const adminToken = jwt.sign({ tokenType: "admin", adminId: 1, jti: `admin-${Date.now()}` }, jwtSecret);
  const req = requestMock(adminToken);
  let called = false;
  await withSessionRows([{ session_id: "active" }], async () => {
    await requireAdmin(req, responseMock(), () => { called = true; });
  });
  assert.equal(called, true);
  assert.equal(req.admin.adminId, 1);
});

test("requireRole allows configured roles and rejects others", () => {
  let allowedCalled = false;
  const next = () => { allowedCalled = true; };
  const allowedRequest = { user: { roleId: 2 } };
  requireRole([2])(allowedRequest, responseMock(), next);
  assert.equal(allowedCalled, true);

  const response = responseMock();
  requireRole([1])(allowedRequest, response, next);
  assert.equal(response.statusCode, 403);
});

test("requireAnyPermission needs at least one permission name", async () => {
  const { requireAnyPermission } = await import("../middleware/authMiddleware.js");
  assert.throws(() => requireAnyPermission(), /at least one permission/);
  assert.equal(typeof requireAnyPermission("hr_employee:view", "hr_self:access"), "function");
});

test("requireAuth takes the role and current financial year from the database, not the token", async () => {
  const token = jwt.sign({ userId: 7, companyId: 3, roleId: 1, financialYearId: 4, jti: `fresh-${Date.now()}` }, jwtSecret);
  const req = requestMock(token);
  req.companyPool = { query: async () => ({ rows: [{ role_id: 5, current_financial_year_id: 9 }] }) };
  let called = false;
  await withSessionRows([{ session_id: "active" }], async () => {
    await requireAuth(req, responseMock(), () => { called = true; });
  });
  assert.equal(called, true);
  assert.equal(req.user.roleId, 5);
  assert.equal(req.user.financialYearId, 9);
});
