import { isVercel, stagingRuntime } from "./runtime-config.ts";
import { attachDatabasePool } from "@vercel/functions";
import dotenv from "dotenv";
import pg from "pg";
import fs from "node:fs";
import { assertRuntimeRole } from "./db-role.ts";
import { assertProjectDatabase } from "./db-identity.ts";
// A SQL DATE is a calendar day, not midnight in the developer machine's zone.
pg.types.setTypeParser(1082, (value) => value);
if (!isVercel) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: ".env.local", quiet: true });
}
const staging = isVercel ? stagingRuntime(process.env) : undefined;
const adminContext = process.env.PITCHSIDE_DB_CONTEXT === "admin";
if (
  adminContext &&
  /[\\/]apps[\\/]api[\\/]src[\\/](main|worker)\.ts$/.test(process.argv[1] || "")
)
  throw new Error(
    "API and worker cannot run with the administrative database context.",
  );
export function requireRuntimeDatabaseContext() {
  if (adminContext)
    throw new Error(
      "API and worker cannot run with the administrative database context.",
    );
}
if (adminContext) {
  if (!fs.existsSync(".env.admin.local"))
    throw new Error("Run npm run db:setup before administrative tooling.");
  dotenv.config({ path: ".env.admin.local", override: true, quiet: true });
}
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Run npm run db:setup before starting the API.");
if (!staging) {
  if (process.env.APP_ENV !== "local")
    throw new Error(
      "Public runtime is disabled until production readiness is verified.",
    );
  const config = JSON.parse(fs.readFileSync("supabase/config.jsonc", "utf8"));
  const database = new URL(url);
  const authEndpoint = new URL(process.env.SUPABASE_URL || "http://invalid");
  if (
    !["127.0.0.1", "localhost"].includes(database.hostname) ||
    Number(database.port) !== config.db.port ||
    !["127.0.0.1", "localhost"].includes(authEndpoint.hostname) ||
    Number(authEndpoint.port) !== config.api.port ||
    Number(process.env.LOCAL_SMTP_PORT) !== config.local_smtp.smtp_port
  ) {
    throw new Error(
      "Local service endpoints do not match the isolated Pitchside configuration. Run npm run db:setup.",
    );
  }
}
const migrationBootstrap = /[\\/]scripts[\\/]migrate\.ts$/.test(
  process.argv[1] || "",
);
const options: pg.PoolConfig = {
  application_name: adminContext
    ? "pitchside-admin-tools"
    : "pitchside-runtime",
  max: staging ? 5 : 10,
  ...(staging
    ? {
        ssl: { rejectUnauthorized: true, ca: process.env.SUPABASE_CA_BASE64 ? Buffer.from(process.env.SUPABASE_CA_BASE64, "base64").toString("utf8") : undefined },
        idleTimeoutMillis: 5000,
        allowExitOnIdle: true,
      }
    : {}),
  connectionTimeoutMillis: 5000,
  onConnect: async (client) => {
    // A database restart can disconnect a checked-out client between queries.
    // pg's pool only owns the error listener while the client is idle. Active
    // queries still reject normally; this prevents an unhandled EventEmitter
    // error from killing the supervised worker during the gap.
    client.on("error", (error: any) => {
      console.error("Database connection closed", { code: error.code });
    });
    await assertProjectDatabase(
      client,
      migrationBootstrap && !staging,
      staging?.identity,
    );
    if (!adminContext) await assertRuntimeRole(client);
  },
};
// Only LISTEN and session locks need a dedicated database connection.
// Supavisor multiplexes ordinary queries and transactions on port 6543.
const transactionUrl = new URL(url);
if (staging) transactionUrl.port = "6543";
export const pool = new pg.Pool({
  ...options, connectionString: staging ? transactionUrl.href : url,
});
export const sessionPool = staging
  ? new pg.Pool({ ...options, connectionString: url, max: 3 })
  : pool;
if (staging) {
  attachDatabasePool(pool);
  attachDatabasePool(sessionPool);
  sessionPool.on("error", (error: any) =>
    console.error("Session connection closed", { code: error.code }),
  );
}
// A local database restart can close idle pool connections. Let pg evict
// them; an unhandled EventEmitter error otherwise terminates the API.
pool.on("error", (error: any) => {
  console.error("Database idle connection closed", { code: error.code });
});
export type DB = pg.Pool | pg.PoolClient;
export async function rows<T = any>(
  db: DB,
  sql: string,
  args: unknown[] = [],
): Promise<T[]> {
  return (await db.query(sql, args)).rows;
}
export async function one<T = any>(
  db: DB,
  sql: string,
  args: unknown[] = [],
): Promise<T | undefined> {
  return (await rows<T>(db, sql, args))[0];
}
export async function transaction<T>(
  fn: (db: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    const result = await fn(c);
    await c.query("commit");
    return result;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}
export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function ensure(
  condition: unknown,
  status: number,
  message: string,
): asserts condition {
  if (!condition) throw new AppError(status, message);
}
