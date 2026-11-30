import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(backendDir, "dist");
const runtimePaths = [
  "config",
  "constants",
  "controllers",
  "middleware",
  "routes",
  "services",
  "sql",
  "utils",
  "scripts/hrmsMigrate.js",
  "index.js",
  "package-lock.json",
  ".env.example",
];

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

for (const relativePath of runtimePaths) {
  const source = path.join(backendDir, relativePath);
  if (!fs.existsSync(source)) {
    throw new Error(`Build input does not exist: ${relativePath}`);
  }
  fs.cpSync(source, path.join(distDir, relativePath), { recursive: true });
}

const packageJson = JSON.parse(
  fs.readFileSync(path.join(backendDir, "package.json"), "utf8")
);
packageJson.scripts = {
  start: "node index.js",
  "hrms:migrate": "node scripts/hrmsMigrate.js",
};
fs.writeFileSync(
  path.join(distDir, "package.json"),
  `${JSON.stringify(packageJson, null, 2)}\n`
);
