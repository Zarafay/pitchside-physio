import pg from "pg";
import fs from "node:fs";
import { parse } from "dotenv";
import { assertRuntimeRole } from "../../apps/api/src/db-role.ts";

// Admin tooling cannot assume SET ROLE is available. Exercise the actual login
// and assert its identity before making claims about runtime grants or RLS.
export function runtimePool() {
  return new pg.Pool({
    connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 5000,
    onConnect: assertRuntimeRole,
  });
}
