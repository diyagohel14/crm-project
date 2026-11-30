// services/hr/hrDefaults.js
//
// Everything hrSetupService seeds for a new company. These are STARTING
// POINTS stored as ordinary rows: HR edits them through the /api/hrms configuration endpoints
// and nothing in the engines is hard-coded to these numbers.
//
// The statutory rows follow the common Indian defaults (EPF, ESI and a
// Professional Tax slab). Statutory rates, wage ceilings and state PT slabs
// change - have your payroll consultant confirm them before the first payroll.

export const DEFAULT_LEAVE_TYPES = [
    { code: "CL", name: "Casual Leave", is_paid: true, annual_quota: 12, accrual_method: "monthly", max_consecutive_days: 3, sort_order: 10 },
    { code: "SL", name: "Sick Leave", is_paid: true, annual_quota: 7, accrual_method: "annual", doc_required_after_days: 2, sort_order: 20 },
    { code: "EL", name: "Earned Leave", is_paid: true, annual_quota: 15, accrual_method: "monthly", min_service_days: 90,
      carry_forward: true, carry_forward_max: 30, max_balance: 45, encashable: true, count_weekoffs: false, sort_order: 30 },
    { code: "ML", name: "Maternity Leave", is_paid: true, annual_quota: 182, accrual_method: "annual", half_day_allowed: false,
      gender_restriction: "female", min_service_days: 80, count_weekoffs: true, sort_order: 40 },
    { code: "CO", name: "Compensatory Off", is_paid: true, annual_quota: 0, accrual_method: "none", is_comp_off: true, sort_order: 50 },
    { code: "LOP", name: "Leave Without Pay", is_paid: false, tracks_balance: false, annual_quota: 0, accrual_method: "none", sort_order: 90 },
];

export const DEFAULT_COMPONENTS = [
    { code: "BASIC", name: "Basic Salary", component_type: "earning", is_basic: true, include_in_pf_wage: true, sort_order: 10 },
    { code: "HRA", name: "House Rent Allowance", component_type: "earning", sort_order: 20 },
    { code: "CONV", name: "Conveyance Allowance", component_type: "earning", sort_order: 30 },
    { code: "SPL", name: "Special Allowance", component_type: "earning", sort_order: 40 },
];

export const DEFAULT_STRUCTURE = {
    name: "Standard",
    description: "Basic 50% of gross, HRA 40% of basic, conveyance fixed, special allowance balances the gross",
    is_default: true,
    lines: [
        { code: "BASIC", calc_type: "percent_of_gross", value: 50 },
        { code: "HRA", calc_type: "percent_of_basic", value: 40 },
        { code: "CONV", calc_type: "fixed", value: 1600 },
        { code: "SPL", calc_type: "balance", value: 0 },
    ],
};

export const DEFAULT_STATUTORY_RULES = [
    { code: "PF_EE", name: "Provident Fund (employee)", party: "employee", base: "pf_wage", method: "percent", rate: 12,
      base_cap: 15000, applies_flag: "pf_applicable", sort_order: 10 },
    { code: "PF_ER", name: "Provident Fund (employer)", party: "employer", base: "pf_wage", method: "percent", rate: 12,
      base_cap: 15000, applies_flag: "pf_applicable", sort_order: 20 },
    { code: "ESI_EE", name: "ESI (employee)", party: "employee", base: "esi_wage", method: "percent", rate: 0.75,
      eligibility_max_gross: 21000, applies_flag: "esi_applicable", rounding: "ceil", sort_order: 30 },
    { code: "ESI_ER", name: "ESI (employer)", party: "employer", base: "esi_wage", method: "percent", rate: 3.25,
      eligibility_max_gross: 21000, applies_flag: "esi_applicable", rounding: "ceil", sort_order: 40 },
    // Gujarat-style slab: nil up to 12,000, 200 above. slab: from <= base < to; to = null is open ended.
    { code: "PT", name: "Professional Tax", party: "employee", base: "gross_earned", method: "slab", rate: 0,
      applies_flag: "pt_applicable", rounding: "none", sort_order: 50,
      slabs: [{ from: 0, to: 12000, amount: 0 }, { from: 12000, to: null, amount: 200 }] },
];

export const ONBOARDING_TASKS = [
    { key: "docs_id", title: "Collect ID proof (Aadhaar / PAN)", dueDays: 3 },
    { key: "docs_edu", title: "Collect education and previous employment documents", dueDays: 7 },
    { key: "bank", title: "Capture bank account details for payroll", dueDays: 3 },
    { key: "statutory", title: "Confirm PF / ESI / UAN details", dueDays: 7 },
    { key: "contract", title: "Issue and file signed appointment letter", dueDays: 3 },
    { key: "safety", title: "Site safety induction / PPE issue", dueDays: 2 },
    { key: "access", title: "Create ERP login and assign permissions", dueDays: 5 },
];

export const OFFBOARDING_TASKS = [
    { key: "handover", title: "Complete work handover", dueDays: -3 },
    { key: "assets", title: "Collect assets (laptop, ID card, PPE, tools)", dueDays: -1 },
    { key: "access", title: "Revoke system and site access", dueDays: 0 },
    { key: "clearance", title: "Department clearances signed off", dueDays: 0 },
    { key: "settlement", title: "Review and finalize full-and-final settlement", dueDays: 2 },
    { key: "documents", title: "Issue relieving and experience letters", dueDays: 7 },
];
