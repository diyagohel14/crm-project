// services/payslipPdfService.js
//
// Renders the payslip object produced by hrPayrollController.loadPayslip().
// PDFKit's built-in Helvetica has no rupee glyph, so amounts use "Rs.".

import PDFDocument from "pdfkit";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** 1234567.5 -> "12,34,567.50" (Indian digit grouping). */
export function formatNumber(value) {
  const n = Number(value);
  const safe = Number.isFinite(n) ? n : 0;
  const [int, dec] = Math.abs(safe).toFixed(2).split(".");
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3);
  const grouped = rest ? `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",")},${last3}` : last3;
  return `${safe < 0 ? "-" : ""}${grouped}.${dec}`;
}

export function formatMoney(value) {
  return `Rs. ${formatNumber(value)}`;
}

const text = (v) => (v === null || v === undefined || v === "" ? "-" : String(v));
const days = (v) => { const n = Number(v); return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : "0"; };

/**
 * @param {object} slip    payslip from loadPayslip()
 * @param {{company_name?:string, address?:string}} company
 * @param {{compress?:boolean}} [options]  compress:false makes the PDF text inspectable in tests
 * @returns {Promise<Buffer>}
 */
export function buildPayslipPdf(slip, company = {}, options = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40, compress: options.compress !== false, info: { Title: "Payslip" } });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));

    try {
      const left = doc.page.margins.left;
      const width = doc.page.width - left - doc.page.margins.right;
      const emp = slip.employee ?? {};
      const month = MONTHS[(Number(slip.period_month) || 1) - 1];
      const isFinal = ["approved", "paid"].includes(slip.run_status);

      doc.font("Helvetica-Bold").fontSize(16).text(company.company_name || "", { align: "center" });
      if (company.address) doc.font("Helvetica").fontSize(9).fillColor("#555").text(company.address, { align: "center" }).fillColor("black");
      doc.moveDown(0.6);
      doc.font("Helvetica-Bold").fontSize(13).text(`Payslip for ${month} ${slip.period_year}`, { align: "center" });
      if (!isFinal) doc.font("Helvetica-Bold").fontSize(10).fillColor("#b45309").text("DRAFT - payroll not yet approved", { align: "center" }).fillColor("black");
      doc.moveDown(0.8);

      // employee block (two columns)
      const pairs = [
        ["Employee", emp.name], ["Employee code", emp.employee_code],
        ["Designation", emp.designation], ["Department", emp.department],
        ["Date of joining", emp.joining_date], ["PAN", emp.pan_no],
        ["UAN", emp.uan_no], ["Bank account", emp.bank_account_masked],
      ];
      doc.fontSize(9.5);
      let y = doc.y;
      pairs.forEach(([label, value], i) => {
        const x = left + (i % 2) * (width / 2);
        if (i % 2 === 0 && i > 0) y += 15;
        doc.font("Helvetica").fillColor("#555").text(`${label}:`, x, y, { width: 85, lineBreak: false });
        doc.font("Helvetica-Bold").fillColor("black").text(text(value), x + 88, y, { width: width / 2 - 95, lineBreak: false });
      });
      y += 24;

      // attendance summary
      doc.font("Helvetica").fontSize(9).fillColor("#333").text(
        `Pay basis: ${text(slip.pay_basis)}   |   Period days: ${days(slip.period_days)}   |   Payable days: ${days(slip.payable_days)}   |   Present: ${days(slip.present_days)}   |   Paid leave: ${days(slip.paid_leave_days)}   |   Loss of pay: ${days(slip.lop_days)}   |   Overtime hrs: ${days(slip.overtime_hours)}`,
        left, y, { width }).fillColor("black");
      y = doc.y + 10;

      // earnings | deductions
      const colW = (width - 20) / 2;
      const rows = (list) => (list && list.length ? list : [{ name: "-", amount: null }]);
      const drawTable = (title, list, x, top) => {
        doc.font("Helvetica-Bold").fontSize(10).text(title, x, top, { width: colW });
        doc.moveTo(x, top + 14).lineTo(x + colW, top + 14).strokeColor("#999").stroke();
        let ty = top + 20;
        doc.font("Helvetica").fontSize(9.5);
        for (const l of rows(list)) {
          doc.text(text(l.name), x, ty, { width: colW - 90, lineBreak: false });
          if (l.amount !== null) doc.text(formatNumber(l.amount), x + colW - 90, ty, { width: 90, align: "right", lineBreak: false });
          ty += 14;
        }
        return ty;
      };
      const endE = drawTable("Earnings", slip.earnings, left, y);
      const endD = drawTable("Deductions", slip.deductions, left + colW + 20, y);
      y = Math.max(endE, endD) + 4;

      doc.moveTo(left, y).lineTo(left + width, y).strokeColor("#999").stroke();
      y += 6;
      doc.font("Helvetica-Bold").fontSize(10);
      doc.text(`Gross earnings: ${formatMoney(slip.gross_earnings)}`, left, y, { width: colW, lineBreak: false });
      doc.text(`Total deductions: ${formatMoney(slip.total_deductions)}`, left + colW + 20, y, { width: colW, lineBreak: false });
      y += 24;

      doc.rect(left, y, width, 30).fillAndStroke("#f1f5f9", "#cbd5e1");
      doc.fillColor("black").font("Helvetica-Bold").fontSize(13).text(`Net pay: ${formatMoney(slip.net_pay)}`, left + 10, y + 9, { width: width - 20, lineBreak: false });
      y += 42;

      if (slip.employer_contributions?.length) {
        doc.font("Helvetica-Bold").fontSize(9.5).text("Employer contributions (not part of take-home)", left, y);
        y = doc.y + 3;
        doc.font("Helvetica").fontSize(9);
        for (const l of slip.employer_contributions) {
          doc.text(`${text(l.name)}: ${formatMoney(l.amount)}`, left, y, { width, lineBreak: false });
          y += 13;
        }
        y += 4;
      }

      doc.font("Helvetica").fontSize(9).text(`Payment status: ${text(slip.payment_status)}   |   Paid so far: ${formatMoney(slip.paid_amount)}`, left, y, { width });
      y = doc.y + 6;

      const warnings = (slip.warnings ?? []).filter(Boolean);
      if (warnings.length) {
        doc.font("Helvetica-Bold").fontSize(9).text("Notes", left, y);
        doc.font("Helvetica").fontSize(8.5).fillColor("#555");
        for (const w of warnings) doc.text(`- ${w}`, left, doc.y + 1, { width });
        doc.fillColor("black");
      }

      doc.font("Helvetica-Oblique").fontSize(8).fillColor("#777")
        .text("This is a computer-generated payslip and does not require a signature.", left, doc.page.height - 60, { width, align: "center" });
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}
