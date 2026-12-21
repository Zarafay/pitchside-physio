import fs from "node:fs";
import { pool, transaction } from "../apps/api/src/db.ts";
await pool.query(
  "create schema if not exists private; create table if not exists private.applied_migrations(name text primary key,applied_at timestamptz default now())",
);
for (const name of fs
  .readdirSync("supabase/migrations")
  .filter((x) => x.endsWith(".sql"))
  .sort())
  await transaction(async (db) => {
    if (
      (
        await db.query(
          "select 1 from private.applied_migrations where name=$1",
          [name],
        )
      ).rowCount
    )
      return;
    const exists = (await db.query("select to_regclass('public.profiles') x"))
      .rows[0].x;
    if (name === "202612020001_core.sql" && exists) {
      await db.query(
        "insert into private.applied_migrations(name) values($1)",
        [name],
      );
      console.log("Recorded CLI migration", name);
      return;
    }
    await db.query(fs.readFileSync(`supabase/migrations/${name}`, "utf8"));
    await db.query("insert into private.applied_migrations(name) values($1)", [
      name,
    ]);
    console.log("Applied", name);
  });
await pool.end();
