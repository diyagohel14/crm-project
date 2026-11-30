// services/hr/hrContext.js
//
// Request plumbing shared by the HR controllers: the tenant pool, effective
// permissions, "who is the caller as an employee", reporting-line visibility
// scope, transactions and audit logging.
//
//   router.get("/x", requireAuth, hr(async (c) => { ... return data; }))
//
// The handler receives a context `c` and returns the JSON payload (or
// { status, body }). Thrown httpError()s become responses; anything else is a
// 500 that does not leak internals in production.

import { getCompanyPool } from "../../config/companyPoolManager.js";
import { logAudit } from "../authService.js";
import { buildEffectivePermissionSummary, hasPermission } from "../permissionService.js";
import { getRequestInfo } from "../../utils/crypto.js";
import { httpError, sendError } from "../crmService.js";
import { reportingTree } from "./hrCommon.js";


// audit_logs.action_type is constrained to these values (sql/02_company_db_schema.sql)
const AUDIT_CATEGORY = {
    CREATE: "CREATE", GENERATE: "CREATE", UPDATE: "UPDATE", DELETE: "DELETE",
    APPROVE: "APPROVE", APPROVED: "APPROVE", FINALIZE: "APPROVE",
    ADJUST: "UPDATE", PAY: "UPDATE", PAY_ALL: "UPDATE", MANUAL: "UPDATE", REPROCESS: "UPDATE", VERIFY: "UPDATE",
    REJECT: "STATUS_CHANGE", REJECTED: "STATUS_CHANGE", CANCEL: "STATUS_CHANGE", CANCELLED: "STATUS_CHANGE",
    VOID: "STATUS_CHANGE", REVERSE: "STATUS_CHANGE",
};
export const auditCategory = (verb) => AUDIT_CATEGORY[verb] ?? "STATUS_CHANGE";

export const positiveInt = (v, name = "id") => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw httpError(400, `${name} must be a positive whole number`);
    return n;
};

export function buildContext(req, pool) {
    const { companyId, userId, roleId } = req.user;
    let permissionsPromise = null;
    let selfPromise = null;
    let scopePromise = null;

    const loadPermissions = () => {
        if (req.user.permissions) return Promise.resolve(req.user.permissions);
        permissionsPromise ??= (async () => {
            const [role, user] = await Promise.all([
                pool.query(
                    `SELECT rp.is_allowed, p.permission_name, p.module_name FROM role_permissions rp
                       JOIN permissions p ON p.permission_id = rp.permission_id
                      WHERE rp.role_id = $1 AND rp.company_id = $2 AND p.status = TRUE AND p.company_id = $2`, [roleId, companyId]),
                pool.query(
                    `SELECT up.is_allowed, p.permission_name, p.module_name FROM user_permissions up
                       JOIN permissions p ON p.permission_id = up.permission_id
                      WHERE up.user_id = $1 AND up.company_id = $2 AND p.status = TRUE AND p.company_id = $2`, [userId, companyId]),
            ]);
            req.user.permissions = buildEffectivePermissionSummary(role.rows, user.rows).permissions;
            return req.user.permissions;
        })();
        return permissionsPromise;
    };

    const c = {
        req, pool, companyId, userId, roleId,
        body: req.body ?? {}, query: req.query ?? {}, params: req.params ?? {},

        async can(permission) { return hasPermission(await loadPermissions(), permission); },
        async require(permission) {
            if (!(await c.can(permission))) throw httpError(403, `Missing required permission: ${permission}`);
        },
        async requireAny(...permissions) {
            for (const p of permissions) if (await c.can(p)) return p;
            throw httpError(403, `Missing required permission: ${permissions.join(" or ")}`);
        },

        /** The caller's own employee row (or null when the login is not linked to an employee). */
        self() {
            selfPromise ??= pool.query(
                `SELECT employee_id, first_name, last_name, status FROM hr_employees
                  WHERE company_id = $1 AND user_id = $2 AND is_deleted = FALSE`, [companyId, userId]).then((r) => r.rows[0] ?? null);
            return selfPromise;
        },
        async selfId() { return (await c.self())?.employee_id ?? null; },
        async requireSelf() {
            await c.require("hr_self:access");
            const me = await c.self();
            if (!me) throw httpError(409, "Your login is not linked to an employee record; ask HR to link it");
            return me;
        },

        /** null = everyone; otherwise the employee ids the caller may see (self + reporting line). */
        scope() {
            scopePromise ??= (async () => {
                if (await c.can("hr_scope:all")) return null;
                const me = await c.selfId();
                return me ? reportingTree(pool, companyId, me) : [];
            })();
            return scopePromise;
        },
        async assertVisible(employeeId) {
            const ids = await c.scope();
            if (ids && !ids.includes(employeeId)) throw httpError(403, "You do not have access to that employee");
            return employeeId;
        },
        /**
         * Resolves the employee a request acts on: the caller themselves (needs hr_self:access) or,
         * when `employee_id` names someone else, a person the caller may act for (needs `onBehalfPermission` and visibility).
         */
        async actingEmployee(requested, onBehalfPermission) {
            const me = await c.selfId();
            if (requested == null || requested === "" || Number(requested) === me) {
                await c.requireSelf();
                return me;
            }
            await c.require(onBehalfPermission);
            const id = positiveInt(requested, "employee_id");
            await c.assertVisible(id);
            return id;
        },

        async tx(fn) {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                const out = await fn(client);
                await client.query("COMMIT");
                return out;
            } catch (err) {
                await client.query("ROLLBACK").catch(() => { });
                throw err;
            } finally {
                client.release();
            }
        },

        async audit(db, { page, table, id, action, description, value = null }) {
            const { ipAddress, deviceInfo } = getRequestInfo(req);
            const verb = String(action ?? "").toUpperCase();
            const category = auditCategory(verb);
            await logAudit(db, {
                module_name: "HRMS", page_name: page, table_name: table, table_id: String(id ?? ""), action_type: category,
                // audit_logs.action_type only accepts a fixed set, so the specific HR verb is kept in the description
                action_description: (category === verb ? description : `[${verb}] ${description}`).slice(0, 255),
                new_value: value == null ? null : JSON.stringify(value),
                user_id: userId, role_id: roleId, ip_address: ipAddress, device_info: deviceInfo, company_id: companyId,
            });
        },
    };
    return c;
}

/** Wraps an async handler: builds the context, sends its return value, maps errors. */
export function hr(handler, { status = 200 } = {}) {
    return async (req, res) => {
        try {
            const pool = req.companyPool ?? await getCompanyPool(req.user.companyId);
            const c = buildContext(req, pool);
            const out = await handler(c, res);
            if (res.headersSent) return undefined;
            if (out && typeof out === "object" && "__status" in out) {
                const { __status, ...body } = out;
                return res.status(__status).json({ success: true, ...body });
            }
            return res.status(status).json({ success: true, ...(out ?? {}) });
        } catch (err) {
            return sendError(res, `hr:${req.method} ${req.path}`, err, "HR request failed");
        }
    };
}

export const created = (body) => ({ __status: 201, ...body });

/** Sanitised paging (limit 1..500). */
export function paging(query, def = 100) {
    const limit = Math.min(Math.max(parseInt(query.limit, 10) || def, 1), 500);
    const offset = Math.max(parseInt(query.offset, 10) || 0, 0);
    return { limit, offset };
}
