import { adminPool } from "../config/adminDb.js";
import { getAppConfig } from "../utils/env.js";

const { jwtIdleTimeout } = getAppConfig();

export async function createAuthSession({ sessionId, userId, companyId, tokenType }) {
  await adminPool.query(
    `DELETE FROM auth_sessions
      WHERE last_activity <= NOW() - $1::interval`,
    [jwtIdleTimeout]
  );
  await adminPool.query(
    `INSERT INTO auth_sessions (session_id, user_id, company_id, token_type)
     VALUES ($1, $2, $3, $4)`,
    [sessionId, userId, companyId, tokenType]
  );
}

export async function touchAuthSession(sessionId, tokenType) {
  if (!sessionId) return false;

  const { rows } = await adminPool.query(
    `UPDATE auth_sessions
        SET last_activity = NOW()
      WHERE session_id = $1
        AND token_type = $2
        AND last_activity > NOW() - $3::interval
        AND (token_type <> 'admin' OR EXISTS (
              SELECT 1 FROM admins a WHERE a.admin_id = auth_sessions.user_id AND a.status = 'active'))
      RETURNING session_id`,
    [sessionId, tokenType, jwtIdleTimeout]
  );
  return rows.length > 0;
}

export async function endAuthSession(sessionId, tokenType) {
  if (!sessionId) return;
  await adminPool.query(
    "DELETE FROM auth_sessions WHERE session_id = $1 AND token_type = $2",
    [sessionId, tokenType]
  );
}

/** Logs a tenant user out everywhere (optionally keeping the caller's own session). */
export async function endUserSessions(userId, companyId, { exceptSessionId = null } = {}) {
  await adminPool.query(
    `DELETE FROM auth_sessions
      WHERE token_type = 'company' AND user_id = $1 AND company_id = $2
        AND ($3::uuid IS NULL OR session_id <> $3::uuid)`,
    [userId, companyId, exceptSessionId]
  );
}

/** Logs every user of a company out (company suspended or deleted). */
export async function endCompanySessions(companyId) {
  await adminPool.query(
    "DELETE FROM auth_sessions WHERE token_type = 'company' AND company_id = $1",
    [companyId]
  );
}
