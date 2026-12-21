import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { generateKey } from "openpgp";
import { parse } from "dotenv";

// Offline only. Never imports db.ts, calls a provider, copies local secrets or
// overwrites existing key material. The SQL is a review artifact for a NEW DB.
const directory = ".local/vercel-staging";
const ref = process.argv[2] || "__PROJECT_REF__";
if (process.argv.length > 3 || (process.argv[2] && !/^[a-z0-9]{20}$/.test(ref)))
  throw Error("Expected a Supabase project ref.");
await mkdir(".local", { recursive: true, mode: 0o700 });
await mkdir(directory, { mode: 0o700 });
const file = (name: string, content: string) =>
  writeFile(directory + "/" + name, content, { mode: 0o600, flag: "wx" });
const keyId = randomUUID();
const { privateKey, publicKey } = await generateKey({
  type: "rsa",
  rsaBits: 3072,
  userIDs: [{ name: "Pitchside staging email" }],
  format: "armored",
});
const config = parse(await readFile("infra/vercel/staging.env.example"));
for (const name of ["RATE_LIMIT_SECRET", "WORKER_SECRET", "CRON_SECRET"])
  config[name] = randomBytes(32).toString("hex");
config.AUTH_EMAIL_KEYS_JSON = JSON.stringify({ [keyId]: privateKey });
if (process.argv[2]) config.SUPABASE_URL = "https://" + ref + ".supabase.co";
await file(
  "settings.env",
  Object.entries(config)
    .map(([k, v]) => k + "=" + v)
    .join("\n") + "\n",
);
const migrations = (await readdir("supabase/migrations"))
  .filter((f) => /^\d+_\w+\.sql$/.test(f))
  .sort();
const parts = [
  `-- Review offline. Use an empty staging project only. Stop on any error.
\\set ON_ERROR_STOP on
do $$ begin
if '__PROJECT_REF__' !~ '^[a-z0-9]{20}$'
   or to_regclass('private.runtime_identity') is not null
   or to_regclass('public.profiles') is not null
   or to_regclass('public.jobs') is not null
   or exists(select 1 from auth.users)
   or exists(select 1 from pg_roles where rolname='pitchside_api')
then raise exception 'Missing staging ref or non-empty project'; end if;
end $$;
create schema if not exists private;
create table private.applied_migrations(name text primary key,applied_at timestamptz default now());`,
];
for (const name of migrations) {
  const sql = await readFile("supabase/migrations/" + name, "utf8");
  parts.push(
    "-- " +
      name +
      "\nbegin;\n" +
      sql.replaceAll(
        "pitchside-physio-local-v1",
        "pitchside-physio-staging-__PROJECT_REF__",
      ) +
      "\ninsert into private.applied_migrations(name) values('" +
      name +
      "');\ncommit;",
  );
}
parts.push(
  (await readFile("infra/vercel/staging.sql", "utf8"))
    .replaceAll("__KEY_ID__", keyId)
    .replace("__PUBLIC_KEY__", publicKey),
);
await file(
  "bootstrap.sql",
  parts.join("\n").replaceAll("__PROJECT_REF__", ref),
);
console.log(
  "Prepared private staging settings and",
  migrations.length,
  "migrations offline. No connections made.",
);
