import "dotenv/config";

const DEFAULTS = {
  sessionSecret: "25aff6c7be813d87809545b5be1c27c2",
  jwtSecret: "c9468946393742e073e6a9ccf5858c09f06696d11588bce5fd521d72c2c0b4dc",
  appEncryptionKey: "0000000000000000000000000000000000000000000000000000000000000000",
  adminDbHost: "localhost",
  adminDbPort: 5432,
  adminDbName: "crm_admin_db",
  adminDbUser: "postgres",
  adminDbPassword: "postgres",
  maintenanceDbHost: "localhost",
  maintenanceDbPort: 5432,
  maintenanceDbUser: "postgres",
  maintenanceDbPassword: "postgres",
  maintenanceDbName: "postgres",
  port: 4500,
  nodeEnv: "development",
};

function toNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Parses a postgres connection string such as Neon's
 *   postgresql://user:pass@ep-xxx-pooler.ap-southeast-1.aws.neon.tech/dbname?sslmode=require
 * into { host, port, name, user, password, sslmode }. Returns null when the value is empty.
 */
export function parseDatabaseUrl(value) {
  if (!value) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("DATABASE_URL is not a valid postgres connection string");
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) {
    throw new Error("DATABASE_URL must start with postgres:// or postgresql://");
  }
  return {
    host: url.hostname,
    port: toNumber(url.port, 5432),
    name: decodeURIComponent(url.pathname.replace(/^\//, "")) || undefined,
    user: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    sslmode: url.searchParams.get("sslmode") || undefined,
  };
}

/**
 * SSL setting for every pg Pool/Client in the app.
 *  - DB_SSL=true / false forces it on or off.
 *  - Otherwise it is on when the URL asks for it (sslmode=require) or the host is Neon.
 * Local Postgres stays without SSL.
 */
function resolveSsl(hosts, sslmode) {
  const explicit = (process.env.DB_SSL || "").toLowerCase();
  let enabled;
  if (explicit === "true" || explicit === "1") enabled = true;
  else if (explicit === "false" || explicit === "0") enabled = false;
  else {
    enabled =
      ["require", "verify-ca", "verify-full", "prefer"].includes(sslmode) ||
      hosts.some((h) => typeof h === "string" && h.endsWith(".neon.tech"));
  }
  if (!enabled) return false;
  return { rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED !== "false" };
}

export function getAppConfig() {
  const nodeEnv = process.env.NODE_ENV || DEFAULTS.nodeEnv;
  const adminUrl = parseDatabaseUrl(process.env.DATABASE_URL);
  const maintenanceUrl = parseDatabaseUrl(process.env.PG_MAINTENANCE_URL) || adminUrl;

  if (nodeEnv === "production") {
    const required = [
      ["SESSION_SECRET", process.env.SESSION_SECRET],
      ["JWT_ACCESS_SECRET or JWT_SECRET", process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET],
      ["APP_ENCRYPTION_KEY", process.env.APP_ENCRYPTION_KEY],
    ];
    // Either DATABASE_URL (Neon) or the separate ADMIN_DB_* / PG_MAINTENANCE_* values.
    if (!adminUrl) {
      required.push(
        ["DATABASE_URL or ADMIN_DB_HOST", process.env.ADMIN_DB_HOST],
        ["ADMIN_DB_NAME", process.env.ADMIN_DB_NAME],
        ["ADMIN_DB_USER", process.env.ADMIN_DB_USER],
        ["ADMIN_DB_PASSWORD", process.env.ADMIN_DB_PASSWORD]
      );
    }
    if (!maintenanceUrl) {
      required.push(
        ["PG_MAINTENANCE_HOST", process.env.PG_MAINTENANCE_HOST],
        ["PG_MAINTENANCE_USER", process.env.PG_MAINTENANCE_USER],
        ["PG_MAINTENANCE_PASSWORD", process.env.PG_MAINTENANCE_PASSWORD]
      );
    }
    const missing = required.find(([, value]) => !value);
    if (missing) {
      throw new Error(`Missing required production environment variable: ${missing[0]}`);
    }

    const secrets = [process.env.SESSION_SECRET, process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET];
    if (secrets.some((secret) => secret.length < 32) || new Set(secrets).size !== secrets.length) {
      throw new Error("Production SESSION_SECRET and JWT secret must be unique and at least 32 characters");
    }
    if (!/^[a-f0-9]{64}$/i.test(process.env.APP_ENCRYPTION_KEY)) {
      throw new Error("Production APP_ENCRYPTION_KEY must be a 64-character hex string");
    }
  }

  const appEncryptionKey = process.env.APP_ENCRYPTION_KEY || DEFAULTS.appEncryptionKey;

  // Values from DATABASE_URL win; the separate env vars still work for local Postgres.
  const adminDb = {
    host: adminUrl?.host || process.env.ADMIN_DB_HOST || DEFAULTS.adminDbHost,
    port: adminUrl?.port || toNumber(process.env.ADMIN_DB_PORT, DEFAULTS.adminDbPort),
    name: adminUrl?.name || process.env.ADMIN_DB_NAME || DEFAULTS.adminDbName,
    user: adminUrl?.user || process.env.ADMIN_DB_USER || DEFAULTS.adminDbUser,
    password: adminUrl?.password || process.env.ADMIN_DB_PASSWORD || DEFAULTS.adminDbPassword,
  };

  const maintenanceDb = {
    host: maintenanceUrl?.host || process.env.PG_MAINTENANCE_HOST || DEFAULTS.maintenanceDbHost,
    port: maintenanceUrl?.port || toNumber(process.env.PG_MAINTENANCE_PORT, DEFAULTS.maintenanceDbPort),
    user: maintenanceUrl?.user || process.env.PG_MAINTENANCE_USER || DEFAULTS.maintenanceDbUser,
    password: maintenanceUrl?.password || process.env.PG_MAINTENANCE_PASSWORD || DEFAULTS.maintenanceDbPassword,
    // Database to connect to when running CREATE DATABASE. With a connection URL
    // we use the URL's own database, which always exists (Neon may not have "postgres").
    database: process.env.PG_MAINTENANCE_DB || maintenanceUrl?.name || DEFAULTS.maintenanceDbName,
  };

  const ssl = resolveSsl(
    [adminDb.host, maintenanceDb.host],
    adminUrl?.sslmode || maintenanceUrl?.sslmode
  );

  return {
    sessionSecret: process.env.SESSION_SECRET || DEFAULTS.sessionSecret,
    jwtSecret: process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || DEFAULTS.jwtSecret,
    jwtIdleTimeout: process.env.JWT_IDLE_TIMEOUT || "30m",
    appEncryptionKey,
    adminDb,
    maintenanceDb,
    dbSsl: ssl,
    port: toNumber(process.env.PORT, DEFAULTS.port),
    nodeEnv,
  };
}
