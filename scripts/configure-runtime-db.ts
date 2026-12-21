import fs from "node:fs";
import { parse } from "dotenv";
import pg from "pg";
import { pool, transaction } from "../apps/api/src/db.ts";
import { assertProjectDatabase } from "../apps/api/src/db-identity.ts";
import { assertRuntimeRole } from "../apps/api/src/db-role.ts";

const runtime = new URL(parse(fs.readFileSync(".env.local")).DATABASE_URL);
if (
  runtime.username !== "pitchside_api" ||
  !/^[a-f0-9]{64}$/.test(runtime.password)
)
  throw new Error(
    "Run db:setup to generate a restricted local runtime credential.",
  );
const config = JSON.parse(fs.readFileSync("supabase/config.jsonc", "utf8"));
if (
  !["localhost", "127.0.0.1"].includes(runtime.hostname) ||
  Number(runtime.port) !== config.db.port
)
  throw new Error(
    "Runtime configuration must identify the isolated local database.",
  );
try {
  await transaction(async (db) => {
    // Keep the credential out of query text, console output and shell args.
    await db.query("select set_config('pitchside.runtime_password',$1,true)", [
      runtime.password,
    ]);
    await db.query(`do $$ begin
      execute format('alter role pitchside_api login password %L',current_setting('pitchside.runtime_password'));
    end $$`);
  });
  const client = new pg.Client({
    connectionString: runtime.toString(),
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    await assertProjectDatabase(client);
    await assertRuntimeRole(client);
  } finally {
    await client.end();
  }
  console.log("Restricted runtime connection verified; credentials omitted.");
} finally {
  await pool.end();
}
