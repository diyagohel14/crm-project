// scripts/dbSetup.js
//
// Creates the Admin/Master tables (sql/01_admin_master_db.sql) in the database
// that DATABASE_URL (or ADMIN_DB_*) points to - e.g. your Neon database.
// The file uses CREATE TABLE IF NOT EXISTS, so running it again is safe.
//
//   npm run db:setup

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { adminPool } from "../config/adminDb.js";
import { getAppConfig } from "../utils/env.js";

const sqlPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "sql", "01_admin_master_db.sql");

async function main() {
  const { adminDb, dbSsl } = getAppConfig();
  console.log(`Connecting to ${adminDb.host}/${adminDb.name} (ssl: ${dbSsl ? "on" : "off"})...`);
  await adminPool.query(fs.readFileSync(sqlPath, "utf8"));
  const { rows } = await adminPool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`
  );
  console.log(`✓ Admin database ready. Tables: ${rows.map((r) => r.table_name).join(", ")}`);
}

main()
  .catch((err) => {
    console.error("✗ Admin database setup failed:", err.message);
    process.exitCode = 1;
  })
  .finally(() => adminPool.end());
