// routes/adminRoutes.js
import { Router } from "express";
import {
    registerAdmin, loginAdmin, logoutAdmin,
    viewPalnns, createPalnns, updatePalnns, deletePalnns,
    createCompany, viewCompany, deleteCompany, hardDeleteCompany, changeStatus, activateCompany
} from "../controllers/adminController.js";
import { requireAdmin } from "../middleware/adminMiddleware.js";
import { adminPool } from "../config/adminDb.js";

// Only the very first platform admin may self-register (bootstrap); after that a
// logged-in admin must create further admins.
async function requireAdminUnlessFirst(req, res, next) {
    try {
        const { rows } = await adminPool.query("SELECT EXISTS (SELECT 1 FROM admins) AS has_admin");
        if (!rows[0].has_admin) return next();
    } catch (err) {
        console.error("[admin register] failed to check existing admins", err);
        return res.status(503).json({ error: "Unable to verify admin registration" });
    }
    return requireAdmin(req, res, next);
}

const router = Router();

//auth
router.post("/register", requireAdminUnlessFirst, registerAdmin);
router.post("/login", loginAdmin);
router.post("/logout", requireAdmin, logoutAdmin);  //Optional

//subscription plans
router.get("/subscription-plans", requireAdmin, viewPalnns);
router.post("/subscription-plans", requireAdmin, createPalnns);
router.put("/subscription-plans/:planId", requireAdmin, updatePalnns); 
router.delete("/subscription-plans/:planId", requireAdmin, deletePalnns);

// this endpoint provisions a brand new company + database.
//company & profile
router.post("/companies", requireAdmin, createCompany);
router.get("/companies", requireAdmin, viewCompany);
router.get("/companies/:companyId", requireAdmin, viewCompany);
router.delete("/companies/:companyId", requireAdmin, deleteCompany);
router.put("/companies/:companyId", requireAdmin, activateCompany);  // Optional: to reactivate a soft-deleted company
// Irreversible: physically drops the tenant's database. Requires the
// company to already be soft-deleted and the caller to echo back its
// company_code as { confirmCompanyCode } in the body.
router.delete("/companies/:companyId/harddelete", requireAdmin, hardDeleteCompany);
router.put("/change_status/:companyId/:status", requireAdmin, changeStatus);


export default router;
