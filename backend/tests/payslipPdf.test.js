import test from "node:test";
import assert from "node:assert/strict";
import { buildPayslipPdf, formatMoney } from "../services/payslipPdfService.js";

const slip = {
  payroll_item_id: 7, payroll_id: 3, period_year: 2026, period_month: 9, run_status: "approved",
  employee: { employee_code: "EMP/00001", name: "Ravi Patel", designation: "Site Engineer", department: "Projects", joining_date: "2026-08-01", pan_no: "ABCDE1234F", uan_no: null, bank_account_masked: "******4321" },
  pay_basis: "monthly", period_days: 30, payable_days: 29.5, lop_days: 0.5, present_days: 25, paid_leave_days: 2, late_marks: 1, overtime_hours: 3,
  earnings: [{ name: "Basic Salary", amount: 14750 }, { name: "House Rent Allowance", amount: 5900 }],
  deductions: [{ name: "Provident Fund (employee)", amount: 1770 }, { name: "Professional Tax", amount: 200 }],
  employer_contributions: [{ name: "Provident Fund (employer)", amount: 1770 }],
  gross_earnings: 29500, total_deductions: 1970, net_pay: 27530, paid_amount: 0, payment_status: "unpaid", warnings: ["0.5 loss-of-pay day(s) deducted from a 30-day month"],
};

/** Text of an uncompressed PDF: PDFKit writes each run as a TJ array of hex strings split at kerning pairs. */
function pdfText(buf) {
  const lines = [];
  for (const m of buf.toString("latin1").matchAll(/\[([^\]]*)\]\s*TJ/g)) {
    lines.push([...m[1].matchAll(/<([0-9a-f]*)>/gi)].map((h) => Buffer.from(h[1], "hex").toString("latin1")).join(""));
  }
  return lines.join("\n");
}

test("payslip PDF renders every field of the HRMS payslip without NaN or undefined", async () => {
  const buf = await buildPayslipPdf(slip, { company_name: "Teton Projects Pvt Ltd", address: "Ahmedabad" }, { compress: false });
  assert.equal(buf.subarray(0, 4).toString(), "%PDF");
  const text = pdfText(buf);
  assert.ok(!/NaN|undefined/.test(text), "no NaN or undefined in the document");
  for (const needle of ["Payslip for September 2026", "Ravi Patel", "EMP/00001", "27,530.00", "Professional Tax", "Basic Salary", "Teton Projects Pvt Ltd"]) {
    assert.ok(text.includes(needle), `contains ${needle}`);
  }
});

test("payslip PDF copes with empty lines and marks draft runs", async () => {
  const buf = await buildPayslipPdf({ ...slip, run_status: "draft", earnings: [], deductions: [], employer_contributions: [], warnings: [] }, {}, { compress: false });
  assert.ok(pdfText(buf).includes("DRAFT"));
  assert.ok(buf.length > 1000);
});

test("money is formatted in Indian grouping", () => {
  assert.equal(formatMoney(1234567.5), "Rs. 12,34,567.50");
  assert.equal(formatMoney("abc"), "Rs. 0.00");
});
