// controllers/hr/hrCoreController.js
//
// Settings, configuration masters, employees, salary, documents, tasks,
// notifications, self-service profile, analytics and the automation console.

import { httpError } from "../../services/crmService.js";
import { addDays, isYmd, todayIn, toYmd } from "../../services/hr/hrDates.js";
import { boundaryMinutes, getSettings } from "../../services/hr/hrCommon.js";
import {
    ASSIGNMENT_SPEC, COMPONENT_SPEC, DOCUMENT_SPEC, LEAVE_TYPE_SPEC, LOCATION_SPEC, RULE_SPEC, SETTINGS_SPEC,
    insertRow, readFields, updateRow,
} from "../../services/hr/hrFields.js";
import {
    addSalaryRevision, createEmployee, deleteEmployee, getEmployee, listEmployees, updateEmployee,
} from "../../services/hr/hrEmployeeService.js";
import { JOB_NAMES, runDailyJobs } from "../../services/hr/hrAutomationService.js";
import { created, hr, paging, positiveInt } from "../../services/hr/hrContext.js";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const getHrSettings = hr(async (c) => ({ settings: await getSettings(c.pool, c.companyId) }));

export const updateHrSettings = hr(async (c) => {
    const values = readFields(c.body, SETTINGS_SPEC, { partial: true });
    const cur = await getSettings(c.pool, c.companyId);
    const merged = { ...cur, ...values };
    if (Number(merged.half_day_min_hours) > Number(merged.full_day_min_hours)) throw httpError(400, "half_day_min_hours cannot exceed full_day_min_hours");
    if (Number(merged.full_day_min_hours) > Number(merged.standard_daily_hours)) throw httpError(400, "full_day_min_hours cannot exceed standard_daily_hours");
    if (merged.default_shift_end <= merged.default_shift_start) throw httpError(400, "default_shift_end must be after default_shift_start");
    return c.tx(async (client) => {
        const row = await updateRow(client, "hr_settings", { ...values, updated_by: c.userId }, { company_id: c.companyId });
        await c.audit(client, { page: "Settings", table: "hr_settings", id: c.companyId, action: "UPDATE", description: "HR settings changed", value: values });
        return { settings: row };
    });
});

// ---------------------------------------------------------------------------
// Configuration masters
// ---------------------------------------------------------------------------

export const listLocations = hr(async (c) => {
    const r = await c.pool.query(
        `SELECT l.*, p.project_name FROM hr_work_locations l LEFT JOIN tbl_project p ON p.project_id = l.project_id
          WHERE l.company_id = $1 AND l.is_deleted = FALSE ORDER BY l.location_name`, [c.companyId]);
    return { locations: r.rows };
});
export const createLocation = hr(async (c) => {
    const v = readFields(c.body, LOCATION_SPEC);
    if ((v.latitude == null) !== (v.longitude == null)) throw httpError(400, "latitude and longitude go together");
    return created({ location: await insertRow(c.pool, "hr_work_locations", v, { company_id: c.companyId, created_by: c.userId }) });
});
export const updateLocation = hr(async (c) => {
    const id = positiveInt(c.params.locationId, "locationId");
    const row = await updateRow(c.pool, "hr_work_locations", readFields(c.body, LOCATION_SPEC, { partial: true }), { company_id: c.companyId, location_id: id, is_deleted: false });
    if (!row) throw httpError(404, "Work location not found");
    return { location: row };
});
export const deleteLocation = hr(async (c) => {
    const id = positiveInt(c.params.locationId, "locationId");
    const r = await c.pool.query(`UPDATE hr_work_locations SET is_deleted = TRUE, is_active = FALSE WHERE company_id = $1 AND location_id = $2 AND is_deleted = FALSE RETURNING location_id`, [c.companyId, id]);
    if (!r.rows.length) throw httpError(404, "Work location not found");
    await c.pool.query(`UPDATE hr_employees SET work_location_id = NULL WHERE company_id = $1 AND work_location_id = $2`, [c.companyId, id]);
    return {};
});

export const listComponents = hr(async (c) => ({
    components: (await c.pool.query(`SELECT * FROM hr_salary_components WHERE company_id = $1 ORDER BY sort_order, code`, [c.companyId])).rows,
}));
export const createComponent = hr(async (c) => created({ component: await insertRow(c.pool, "hr_salary_components", readFields(c.body, COMPONENT_SPEC), { company_id: c.companyId }) }));
export const updateComponent = hr(async (c) => {
    const row = await updateRow(c.pool, "hr_salary_components", readFields(c.body, COMPONENT_SPEC, { partial: true }), { company_id: c.companyId, component_id: positiveInt(c.params.componentId, "componentId") });
    if (!row) throw httpError(404, "Component not found");
    return { component: row };
});

const STRUCTURE_CALC = ["fixed", "percent_of_gross", "percent_of_basic", "balance"];
function validateStructureLines(lines) {
    if (!Array.isArray(lines) || !lines.length) throw httpError(400, "lines must be a non-empty list");
    const seen = new Set();
    let balance = 0;
    for (const l of lines) {
        const cid = positiveInt(l.component_id, "component_id");
        if (seen.has(cid)) throw httpError(400, "A component can appear once per structure");
        seen.add(cid);
        if (!STRUCTURE_CALC.includes(l.calc_type)) throw httpError(400, `calc_type must be one of ${STRUCTURE_CALC.join(", ")}`);
        if (l.calc_type === "balance") balance++;
        else if (!(Number(l.value) >= 0)) throw httpError(400, "value must be zero or more");
        if (l.calc_type.startsWith("percent") && Number(l.value) > 100) throw httpError(400, "A percentage cannot exceed 100");
    }
    if (balance > 1) throw httpError(400, "Only one line can be the balancing component");
}
async function writeStructureLines(client, companyId, structureId, lines) {
    await client.query(`DELETE FROM hr_salary_structure_lines WHERE structure_id = $1`, [structureId]);
    for (const l of lines) {
        await client.query(
            `INSERT INTO hr_salary_structure_lines (structure_id, component_id, calc_type, value, company_id)
             SELECT $1, component_id, $3, $4, $5 FROM hr_salary_components WHERE company_id = $5 AND component_id = $2 AND component_type = 'earning'`,
            [structureId, l.component_id, l.calc_type, l.calc_type === "balance" ? 0 : Number(l.value), companyId]);
    }
    const n = await client.query(`SELECT COUNT(*)::int AS n FROM hr_salary_structure_lines WHERE structure_id = $1`, [structureId]);
    if (n.rows[0].n !== lines.length) throw httpError(400, "Every line must reference an existing earning component");
}
export const listStructures = hr(async (c) => {
    const s = (await c.pool.query(`SELECT * FROM hr_salary_structures WHERE company_id = $1 ORDER BY is_default DESC, name`, [c.companyId])).rows;
    const l = (await c.pool.query(
        `SELECT sl.*, co.code, co.name AS component_name FROM hr_salary_structure_lines sl JOIN hr_salary_components co ON co.component_id = sl.component_id
          WHERE sl.company_id = $1 ORDER BY co.sort_order`, [c.companyId])).rows;
    return { structures: s.map((x) => ({ ...x, lines: l.filter((y) => y.structure_id === x.structure_id) })) };
});
export const saveStructure = hr(async (c) => {
    const editing = c.params.structureId ? positiveInt(c.params.structureId, "structureId") : null;
    const name = c.body.name == null ? null : String(c.body.name).trim();
    if (!editing && !name) throw httpError(400, "name is required");
    if (c.body.lines !== undefined || !editing) validateStructureLines(c.body.lines);
    return c.tx(async (client) => {
        let row;
        if (editing) {
            const sets = {};
            if (name) sets.name = name;
            if ("description" in c.body) sets.description = c.body.description ? String(c.body.description).slice(0, 255) : null;
            if ("is_active" in c.body) sets.is_active = Boolean(c.body.is_active);
            row = Object.keys(sets).length
                ? await updateRow(client, "hr_salary_structures", sets, { company_id: c.companyId, structure_id: editing })
                : (await client.query(`SELECT * FROM hr_salary_structures WHERE company_id = $1 AND structure_id = $2`, [c.companyId, editing])).rows[0];
            if (!row) throw httpError(404, "Structure not found");
        } else {
            row = await insertRow(client, "hr_salary_structures", { name, description: c.body.description ? String(c.body.description).slice(0, 255) : null }, { company_id: c.companyId });
        }
        if (c.body.is_default === true) {
            await client.query(`UPDATE hr_salary_structures SET is_default = (structure_id = $2) WHERE company_id = $1`, [c.companyId, row.structure_id]);
        }
        if (c.body.lines !== undefined) await writeStructureLines(client, c.companyId, row.structure_id, c.body.lines);
        return editing ? { structure: row } : created({ structure: row });
    });
});

export const listRules = hr(async (c) => ({
    rules: (await c.pool.query(`SELECT * FROM hr_statutory_rules WHERE company_id = $1 ORDER BY sort_order, code`, [c.companyId])).rows,
}));
function checkRule(v) {
    if (v.method === "percent" && (v.rate == null || v.rate > 100)) throw httpError(400, "A percent rule needs a rate up to 100");
    if (v.method === "fixed" && v.rate == null) throw httpError(400, "A fixed rule needs rate (the amount)");
    if (v.method === "slab" && !(JSON.parse(v.slabs ?? "[]").length)) throw httpError(400, "A slab rule needs slabs");
}
export const createRule = hr(async (c) => {
    const v = readFields(c.body, RULE_SPEC);
    checkRule(v);
    return created({ rule: await insertRow(c.pool, "hr_statutory_rules", v, { company_id: c.companyId }) });
});
export const updateRule = hr(async (c) => {
    const id = positiveInt(c.params.ruleId, "ruleId");
    const v = readFields(c.body, RULE_SPEC, { partial: true });
    const cur = (await c.pool.query(`SELECT * FROM hr_statutory_rules WHERE company_id = $1 AND rule_id = $2`, [c.companyId, id])).rows[0];
    if (!cur) throw httpError(404, "Rule not found");
    checkRule({ ...cur, ...v, slabs: v.slabs ?? JSON.stringify(cur.slabs) });
    return { rule: await updateRow(c.pool, "hr_statutory_rules", v, { company_id: c.companyId, rule_id: id }) };
});

export const listLeaveTypes = hr(async (c) => ({
    leave_types: (await c.pool.query(`SELECT * FROM hr_leave_types WHERE company_id = $1 ORDER BY sort_order, code`, [c.companyId])).rows,
}));
export const createLeaveType = hr(async (c) => created({ leave_type: await insertRow(c.pool, "hr_leave_types", readFields(c.body, LEAVE_TYPE_SPEC), { company_id: c.companyId }) }));
export const updateLeaveType = hr(async (c) => {
    const row = await updateRow(c.pool, "hr_leave_types", readFields(c.body, LEAVE_TYPE_SPEC, { partial: true }), { company_id: c.companyId, leave_type_id: positiveInt(c.params.leaveTypeId, "leaveTypeId") });
    if (!row) throw httpError(404, "Leave type not found");
    return { leave_type: row };
});

// ---------------------------------------------------------------------------
// Employees
// ---------------------------------------------------------------------------

export const listEmployeesHandler = hr(async (c) => {
    const scopeIds = await c.scope();
    const { limit, offset } = paging(c.query);
    const out = await listEmployees(c.pool, {
        companyId: c.companyId, scopeIds, status: c.query.status, departmentId: c.query.department_id, branchId: c.query.branch_id,
        managerId: c.query.manager_id, category: c.query.category, search: c.query.search?.trim() || null, limit, offset,
        includePrivate: false,
    });
    return { employees: out.rows, total: out.total, limit, offset };
});

export const createEmployeeHandler = hr(async (c) => {
    const salary = c.body.salary ?? null;
    if (salary) await c.require("hr_salary:update");
    const canPrivate = await c.can("hr_employee:private:update");
    const emp = await c.tx(async (client) => {
        const row = await createEmployee(client, { companyId: c.companyId, userId: c.userId, data: c.body, salary, canWritePrivate: canPrivate });
        await c.audit(client, { page: "Employees", table: "hr_employees", id: row.employee_id, action: "CREATE", description: `Employee ${row.employee_code} created` });
        return row;
    });
    return created({ employee: await getEmployee(c.pool, { companyId: c.companyId, employeeId: emp.employee_id, includePrivate: canPrivate }) });
});

export const getEmployeeHandler = hr(async (c) => {
    const id = await c.assertVisible(positiveInt(c.params.employeeId, "employeeId"));
    const includePrivate = (await c.can("hr_employee:private:view")) || (id === (await c.selfId()));
    return { employee: await getEmployee(c.pool, { companyId: c.companyId, employeeId: id, includePrivate }) };
});

export const updateEmployeeHandler = hr(async (c) => {
    const id = await c.assertVisible(positiveInt(c.params.employeeId, "employeeId"));
    const canPrivate = await c.can("hr_employee:private:update");
    await c.tx(async (client) => {
        await updateEmployee(client, { companyId: c.companyId, employeeId: id, data: c.body, canWritePrivate: canPrivate });
        await c.audit(client, { page: "Employees", table: "hr_employees", id, action: "UPDATE", description: "Employee updated", value: Object.keys(c.body) });
    });
    return { employee: await getEmployee(c.pool, { companyId: c.companyId, employeeId: id, includePrivate: canPrivate }) };
});

export const deleteEmployeeHandler = hr(async (c) => {
    const id = positiveInt(c.params.employeeId, "employeeId");
    return c.tx(async (client) => {
        await deleteEmployee(client, { companyId: c.companyId, employeeId: id });
        await c.audit(client, { page: "Employees", table: "hr_employees", id, action: "DELETE", description: "Employee deleted" });
        return {};
    });
});

export const listSalary = hr(async (c) => {
    const id = positiveInt(c.params.employeeId, "employeeId");
    const r = await c.pool.query(
        `SELECT s.*, st.name AS structure_name FROM hr_employee_salary s LEFT JOIN hr_salary_structures st ON st.structure_id = s.structure_id
          WHERE s.company_id = $1 AND s.employee_id = $2 ORDER BY s.effective_from DESC`, [c.companyId, id]);
    return { salary: r.rows };
});
export const addSalary = hr(async (c) => {
    const id = positiveInt(c.params.employeeId, "employeeId");
    return created({
        salary: await c.tx(async (client) => {
            const row = await addSalaryRevision(client, { companyId: c.companyId, userId: c.userId, employeeId: id, ...c.body });
            await c.audit(client, { page: "Salary", table: "hr_employee_salary", id: row.salary_id, action: "CREATE", description: `Salary revision effective ${toYmd(row.effective_from)}`, value: { pay_basis: row.pay_basis } });
            return row;
        }),
    });
});

// ---------------------------------------------------------------------------
// Documents and tasks
// ---------------------------------------------------------------------------

export const listDocuments = hr(async (c) => {
    const id = await c.assertVisible(positiveInt(c.params.employeeId, "employeeId"));
    const r = await c.pool.query(
        `SELECT * FROM hr_employee_documents WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE ORDER BY created_at DESC`, [c.companyId, id]);
    return { documents: r.rows };
});
export const addDocument = hr(async (c) => {
    const id = positiveInt(c.params.employeeId, "employeeId");
    const v = readFields(c.body, DOCUMENT_SPEC);
    if (v.issued_on && v.expires_on && v.expires_on < v.issued_on) throw httpError(400, "expires_on is before issued_on");
    const e = await c.pool.query(`SELECT 1 FROM hr_employees WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE`, [c.companyId, id]);
    if (!e.rows.length) throw httpError(404, "Employee not found");
    return created({ document: await insertRow(c.pool, "hr_employee_documents", v, { company_id: c.companyId, employee_id: id, uploaded_by: c.userId }) });
});
export const verifyDocument = hr(async (c) => {
    const r = await c.pool.query(
        `UPDATE hr_employee_documents SET is_verified = $3, updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND document_id = $2 AND is_deleted = FALSE RETURNING *`,
        [c.companyId, positiveInt(c.params.documentId, "documentId"), c.body.is_verified !== false]);
    if (!r.rows.length) throw httpError(404, "Document not found");
    return { document: r.rows[0] };
});
export const deleteDocument = hr(async (c) => {
    const r = await c.pool.query(
        `UPDATE hr_employee_documents SET is_deleted = TRUE, updated_at = CURRENT_TIMESTAMP WHERE company_id = $1 AND document_id = $2 AND is_deleted = FALSE RETURNING document_id`,
        [c.companyId, positiveInt(c.params.documentId, "documentId")]);
    if (!r.rows.length) throw httpError(404, "Document not found");
    return {};
});

export const listTasks = hr(async (c) => {
    const scope = await c.scope();
    const where = ["t.company_id = $1", "t.is_deleted = FALSE"];
    const params = [c.companyId];
    if (scope) { params.push(scope); where.push(`t.employee_id = ANY($${params.length}::int[])`); }
    for (const [q, col] of [["status", "t.status"], ["kind", "t.kind"], ["employee_id", "t.employee_id"]]) {
        if (c.query[q]) { params.push(c.query[q]); where.push(`${col} = $${params.length}`); }
    }
    const r = await c.pool.query(
        `SELECT t.*, NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '') AS employee_name, e.employee_code
           FROM hr_tasks t JOIN hr_employees e ON e.employee_id = t.employee_id
          WHERE ${where.join(" AND ")} ORDER BY t.status, t.due_date NULLS LAST LIMIT 500`, params);
    return { tasks: r.rows };
});
export const createTask = hr(async (c) => {
    const empId = positiveInt(c.body.employee_id, "employee_id");
    const title = String(c.body.title ?? "").trim();
    if (!title) throw httpError(400, "title is required");
    if (c.body.due_date && !isYmd(c.body.due_date)) throw httpError(400, "due_date must be YYYY-MM-DD");
    const kind = c.body.kind ?? "general";
    if (!["onboarding", "offboarding", "general"].includes(kind)) throw httpError(400, "kind must be onboarding, offboarding or general");
    const r = await c.pool.query(
        `INSERT INTO hr_tasks (company_id, employee_id, kind, title, description, due_date, assigned_to, source)
         SELECT $1, e.employee_id, $3, $4, $5, $6, $7, 'manual' FROM hr_employees e WHERE e.company_id = $1 AND e.employee_id = $2 AND e.is_deleted = FALSE RETURNING *`,
        [c.companyId, empId, kind, title.slice(0, 150), c.body.description ?? null, c.body.due_date ?? null, c.body.assigned_to ?? null]);
    if (!r.rows.length) throw httpError(404, "Employee not found");
    return created({ task: r.rows[0] });
});
export const updateTask = hr(async (c) => {
    const status = c.body.status;
    if (!["pending", "done", "skipped"].includes(status)) throw httpError(400, "status must be pending, done or skipped");
    const r = await c.pool.query(
        `UPDATE hr_tasks SET status = $3, completed_by = CASE WHEN $3 = 'pending' THEN NULL ELSE $4 END,
                completed_at = CASE WHEN $3 = 'pending' THEN NULL ELSE CURRENT_TIMESTAMP END
          WHERE company_id = $1 AND task_id = $2 AND is_deleted = FALSE RETURNING *`,
        [c.companyId, positiveInt(c.params.taskId, "taskId"), status, c.userId]);
    if (!r.rows.length) throw httpError(404, "Task not found");
    return { task: r.rows[0] };
});

// ---------------------------------------------------------------------------
// Notifications (the caller's own)
// ---------------------------------------------------------------------------

export const listNotifications = hr(async (c) => {
    const { limit, offset } = paging(c.query, 50);
    const unreadOnly = c.query.unread === "true";
    const [list, counts] = await Promise.all([
        c.pool.query(
            `SELECT notification_id, category, severity, title, body, ref_type, ref_id, is_read, created_at, COUNT(*) OVER()::int AS total_count
               FROM hr_notifications WHERE company_id = $1 AND user_id = $2 AND ($3 = FALSE OR is_read = FALSE)
              ORDER BY created_at DESC, notification_id DESC LIMIT $4 OFFSET $5`, [c.companyId, c.userId, unreadOnly, limit, offset]),
        c.pool.query(`SELECT COUNT(*)::int AS n FROM hr_notifications WHERE company_id = $1 AND user_id = $2 AND is_read = FALSE`, [c.companyId, c.userId]),
    ]);
    return { notifications: list.rows.map(({ total_count, ...n }) => n), total: list.rows[0]?.total_count ?? 0, unread: counts.rows[0].n };
});
export const markNotificationsRead = hr(async (c) => {
    const ids = Array.isArray(c.body.ids) ? c.body.ids.map(Number).filter(Number.isInteger) : null;
    const r = await c.pool.query(
        `UPDATE hr_notifications SET is_read = TRUE, read_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND user_id = $2 AND is_read = FALSE AND ($3::bigint[] IS NULL OR notification_id = ANY($3))`, [c.companyId, c.userId, ids]);
    return { updated: r.rowCount };
});

// ---------------------------------------------------------------------------
// Project assignments (who works on which project; drives auto timesheets)
// ---------------------------------------------------------------------------

export const listAssignments = hr(async (c) => {
    const scope = await c.scope();
    const where = ["a.company_id = $1"];
    const params = [c.companyId];
    if (scope) { params.push(scope); where.push(`a.employee_id = ANY($${params.length}::int[])`); }
    for (const [q, col] of [["employee_id", "a.employee_id"], ["project_id", "a.project_id"]]) {
        if (c.query[q]) { params.push(Number(c.query[q])); where.push(`${col} = $${params.length}`); }
    }
    if (c.query.active === "true") where.push("a.is_active = TRUE AND (a.end_date IS NULL OR a.end_date >= CURRENT_DATE)");
    const r = await c.pool.query(
        `SELECT a.*, p.project_name, NULLIF(TRIM(CONCAT_WS(' ', e.first_name, e.last_name)), '') AS employee_name, e.employee_code
           FROM hr_project_assignments a JOIN tbl_project p ON p.project_id = a.project_id JOIN hr_employees e ON e.employee_id = a.employee_id
          WHERE ${where.join(" AND ")} ORDER BY a.start_date DESC LIMIT 500`, params);
    return { assignments: r.rows };
});
export const createAssignment = hr(async (c) => {
    const v = readFields(c.body, ASSIGNMENT_SPEC);
    if (v.end_date && v.end_date < v.start_date) throw httpError(400, "end_date cannot be before start_date");
    const e = await c.pool.query(`SELECT joining_date FROM hr_employees WHERE company_id = $1 AND employee_id = $2 AND is_deleted = FALSE AND status <> 'exited'`, [c.companyId, v.employee_id]);
    if (!e.rows.length) throw httpError(404, "Employee not found or has exited");
    const p = await c.pool.query(`SELECT 1 FROM tbl_project WHERE company_id = $1 AND project_id = $2 AND is_deleted = FALSE`, [c.companyId, v.project_id]);
    if (!p.rows.length) throw httpError(404, "Project not found");
    // total allocation across overlapping active assignments may not exceed 100%
    const load = await c.pool.query(
        `SELECT COALESCE(SUM(allocation_percent), 0) AS used FROM hr_project_assignments
          WHERE company_id = $1 AND employee_id = $2 AND is_active AND start_date <= COALESCE($4::date, 'infinity'::date) AND (end_date IS NULL OR end_date >= $3)`,
        [c.companyId, v.employee_id, v.start_date, v.end_date ?? null]);
    const alloc = v.allocation_percent ?? 100;
    if (Number(load.rows[0].used) + alloc > 100.001) throw httpError(409, `The employee is already allocated ${load.rows[0].used}% in that period; the total cannot exceed 100%`);
    return created({ assignment: await insertRow(c.pool, "hr_project_assignments", { ...v, allocation_percent: alloc }, { company_id: c.companyId, created_by: c.userId }) });
});
export const closeAssignment = hr(async (c) => {
    const id = positiveInt(c.params.assignmentId, "assignmentId");
    const settings = await getSettings(c.pool, c.companyId);
    const end = c.body.end_date ?? todayIn(settings.timezone, boundaryMinutes(settings));
    if (!isYmd(end)) throw httpError(400, "end_date must be YYYY-MM-DD");
    const r = await c.pool.query(
        `UPDATE hr_project_assignments SET end_date = $3, updated_at = CURRENT_TIMESTAMP
          WHERE company_id = $1 AND assignment_id = $2 AND start_date <= $3 RETURNING *`, [c.companyId, id, end]);
    if (!r.rows.length) throw httpError(404, "Assignment not found, or the end date is before it starts");
    return { assignment: r.rows[0] };
});

// ---------------------------------------------------------------------------
// Dashboard / analytics
// ---------------------------------------------------------------------------

export const getAnalytics = hr(async (c) => {
    const settings = await getSettings(c.pool, c.companyId);
    const today = todayIn(settings.timezone, boundaryMinutes(settings));
    const monthStart = `${today.slice(0, 8)}01`;
    const q = (sql, params = []) => c.pool.query(sql, [c.companyId, ...params]).then((r) => r.rows);
    const [headcount, byDept, att, leaveToday, pendings, payroll, exits, joiners, docs] = await Promise.all([
        q(`SELECT status, COUNT(*)::int AS n FROM hr_employees WHERE company_id = $1 AND is_deleted = FALSE GROUP BY status`),
        q(`SELECT COALESCE(d.department_name, 'Unassigned') AS department, COUNT(*)::int AS n FROM hr_employees e LEFT JOIN departments d ON d.department_id = e.department_id
            WHERE e.company_id = $1 AND e.is_deleted = FALSE AND e.status <> 'exited' GROUP BY 1 ORDER BY 2 DESC`),
        q(`SELECT status, COUNT(*)::int AS n FROM hr_attendance WHERE company_id = $1 AND attendance_date = $2 GROUP BY status`, [addDays(today, -1)]),
        q(`SELECT COUNT(DISTINCT employee_id)::int AS n FROM hr_leave_requests WHERE company_id = $1 AND status = 'approved' AND $2 BETWEEN start_date AND end_date`, [today]),
        q(`SELECT (SELECT COUNT(*) FROM hr_leave_requests WHERE company_id = $1 AND status = 'pending')::int AS leave,
                  (SELECT COUNT(*) FROM hr_overtime WHERE company_id = $1 AND status = 'pending')::int AS overtime,
                  (SELECT COUNT(*) FROM hr_exits WHERE company_id = $1 AND status = 'pending')::int AS exits`),
        q(`SELECT period_year, period_month, status, employee_count, total_gross, total_net, total_employer_cost FROM hr_payroll_runs
            WHERE company_id = $1 AND status <> 'cancelled' ORDER BY period_year DESC, period_month DESC LIMIT 6`),
        q(`SELECT COUNT(*)::int AS n FROM hr_employees WHERE company_id = $1 AND is_deleted = FALSE AND exit_date >= $2`, [monthStart]),
        q(`SELECT COUNT(*)::int AS n FROM hr_employees WHERE company_id = $1 AND is_deleted = FALSE AND joining_date >= $2`, [monthStart]),
        q(`SELECT COUNT(*)::int AS n FROM hr_employee_documents WHERE company_id = $1 AND is_deleted = FALSE AND expires_on IS NOT NULL AND expires_on <= $2`, [addDays(today, 30)]),
    ]);
    const active = headcount.filter((h) => h.status !== "exited").reduce((t, h) => t + h.n, 0);
    return {
        as_of: today,
        headcount: { active, by_status: Object.fromEntries(headcount.map((h) => [h.status, h.n])), by_department: byDept },
        attendance_yesterday: Object.fromEntries(att.map((a) => [a.status, a.n])),
        on_leave_today: leaveToday[0].n,
        pending_approvals: pendings[0],
        joiners_this_month: joiners[0].n,
        exits_this_month: exits[0].n,
        documents_expiring_30d: docs[0].n,
        payroll_runs: payroll,
    };
});

// ---------------------------------------------------------------------------
// Automation console
// ---------------------------------------------------------------------------

export const listAutomationRuns = hr(async (c) => {
    const { limit, offset } = paging(c.query, 60);
    const r = await c.pool.query(
        `SELECT run_id, job_name, run_date, status, attempts, trigger, summary, error, started_at, finished_at FROM hr_automation_runs
          WHERE company_id = $1 ORDER BY run_date DESC, run_id DESC LIMIT $2 OFFSET $3`, [c.companyId, limit, offset]);
    return { runs: r.rows, jobs: JOB_NAMES };
});
export const runAutomationNow = hr(async (c) => {
    const only = c.body.jobs ? [].concat(c.body.jobs).map(String) : null;
    if (only?.some((j) => !JOB_NAMES.includes(j))) throw httpError(400, `jobs must be among ${JOB_NAMES.join(", ")}`);
    const results = await runDailyJobs(c.pool, c.companyId, { only, trigger: "manual", force: c.body.force === true });
    return { results };
});
