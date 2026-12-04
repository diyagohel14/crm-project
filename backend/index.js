// index.js
import express from "express";
import session from "express-session";
import { createCorsMiddleware } from "./middleware/cors.js";
import adminRoutes from "./routes/adminRoutes.js";
import authRoutes from "./routes/authRoutes.js";
import masterRoutes from "./routes/masterRoutes.js";
import partyRoutes from "./routes/partyRoutes.js";
import itemsRoutes from "./routes/itemsRoutes.js";
import quotationRoutes from "./routes/quotationRoutes.js";
import salesorderRoutes from "./routes/salesorderRoutes.js";
import purchaseorderRoutes from "./routes/purchaseorderRoutes.js";
import proformaRoutes from "./routes/proformaRoutes.js";
import deliverychallanRoutes from "./routes/deliverychallanRoutes.js";
import invoiceRoutes from "./routes/invoiceRoutes.js";
import purchaseInvoiceRoutes from "./routes/purchaseInvoiceRoutes.js";
import creditNoteRoutes from "./routes/creditNoteRoutes.js";
import debitNoteRoutes from "./routes/debitNoteRoutes.js";
import inventoryRoutes from "./routes/inventoryRoutes.js";
import projectRoutes from "./routes/projectRoutes.js";
import procurementRoutes from "./routes/procurementRoutes.js";
import leadRoutes from "./routes/leadRoutes.js";
import enquiryRoutes from "./routes/enquiryRoutes.js";
import crmRoutes from "./routes/crmRoutes.js";
import manpowerRoutes from "./routes/manpowerRoutes.js";
import equipmentRoutes from "./routes/equipmentRoutes.js";
import hrRoutes from "./routes/hrRoutes.js";
import { startHrScheduler } from "./services/hr/hrScheduler.js";
import { getAppConfig } from "./utils/env.js";

const config = getAppConfig();
const app = express();

app.use(createCorsMiddleware());
app.use(express.json());

app.use(
  session({
    secret: config.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: config.nodeEnv === "production",
      maxAge: 1000 * 60 * 60 * 8,
    },
  })
);

app.use("/api/admin", adminRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/master", masterRoutes);
app.use("/api/party", partyRoutes);
app.use("/api/items", itemsRoutes);
app.use("/api/crm", crmRoutes); // lead sources, industries, follow-ups
app.use("/api/lead", leadRoutes); // Lead -> (convert) -> Customer
app.use("/api/enquiry", enquiryRoutes); // Enquiry -> Quotation -> Sales Order -> Project
app.use("/api/quotation", quotationRoutes);
app.use("/api/sales_order", salesorderRoutes);
app.use("/api/project", projectRoutes); // Project is the central object: Quotation -> Sales Order -> Project -> Procurement -> Site Execution -> Billing
app.use("/api/procurement", procurementRoutes);
app.use("/api/purchase_order", purchaseorderRoutes);
app.use("/api/proforma", proformaRoutes);
app.use("/api/delivery_challan", deliverychallanRoutes);
app.use("/api/invoice", invoiceRoutes);
app.use("/api/purchase_invoice", purchaseInvoiceRoutes);
app.use("/api/credit_note", creditNoteRoutes);
app.use("/api/debit_note", debitNoteRoutes);
app.use("/api/inventory", inventoryRoutes);
app.use("/api/manpower", manpowerRoutes); // labour trades + project manpower cost logs
app.use("/api/equipment", equipmentRoutes); // equipment register + project equipment cost logs
app.use("/api/hrms", hrRoutes); // Teton HRMS: employees, attendance, leave, payroll - automated by the HR scheduler

app.get("/health", (req, res) => res.json({ ok: true }));

// Unknown routes and errors answer in JSON; stack traces and file paths never reach the client.
app.use((req, res) => res.status(404).json({ success: false, error: "Route not found" }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err?.type === "entity.parse.failed") return res.status(400).json({ success: false, error: "Request body is not valid JSON" });
  if (err?.type === "entity.too.large") return res.status(413).json({ success: false, error: "Request body is too large" });
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error("[unhandled]", err);
  res.status(status).json({ success: false, error: status >= 500 ? "Internal server error" : (err.message || "Request failed") });
});

const PORT = config.port;
app.listen(PORT, () => {
  console.log(`CRM API listening on port ${PORT}`);
  startHrScheduler(); // daily HR automation (attendance, leave accrual, payroll...); HR_SCHEDULER=off disables
});
