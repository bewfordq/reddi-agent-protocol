#!/usr/bin/env node
/**
 * The kit's tests on another OS, without the two suites that need the Postgres database
 * (postgres.test.js, serverless.test.js). Those run against a real database in the Linux
 * package-tests job; this job runs on runners without one. Run after npm run build.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("../dist/tests/", import.meta.url));
const needsDatabase = new Set(["postgres.test.js", "serverless.test.js"]);
const files = readdirSync(dir).filter((f) => f.endsWith(".test.js") && !needsDatabase.has(f)).map((f) => join(dir, f));
const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
