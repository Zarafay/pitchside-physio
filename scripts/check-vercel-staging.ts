import { readFile, lstat } from "node:fs/promises";
import { parse } from "dotenv";
import { readPrivateKey } from "openpgp";
import { stagingRuntime, httpsOrigin } from "../apps/api/src/runtime-config.ts";
import { parseSmtpSettings } from "../apps/api/src/smtp-configuration.ts";
import { credentialStore } from "../apps/api/src/staging-media.ts";

// Check local inputs without contacting providers or printing values.
const directory = ".local/vercel-staging/";
const settings = directory + "settings.env";
const sql = await readFile(directory + "bootstrap.sql", "utf8");
for (const name of [directory, settings, directory + "bootstrap.sql"]) {
  const stat = await lstat(name);
  if (
    stat.isSymbolicLink() ||
    stat.mode & 0o077 ||
    stat.uid !== process.getuid?.()
  )
    throw Error("Private staging files require owner-only permissions.");
}
const env = parse(await readFile(settings));
const problems: string[] = [];
const missing = [
  "APP_URL",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "DATABASE_URL",
  "SMTP_APP_PASSWORD",
  "SMTP_ALLOWED_RECIPIENTS",
  "WORKER_SECRET",
  "CRON_SECRET",
  "RATE_LIMIT_SECRET",
].filter((k) => !env[k]);
if (missing.length) problems.push("Missing " + missing.join(", "));
try {
  const keys = JSON.parse(env.AUTH_EMAIL_KEYS_JSON);
  const keyId = Object.keys(keys)[0];
  const key = await readPrivateKey({ armoredKey: keys[keyId] });
  if (
    !key.isDecrypted() ||
    !sql.includes(key.toPublic().armor().trim()) ||
    !sql.includes(keyId) ||
    sql.includes("BEGIN PGP PRIVATE KEY")
  )
    throw Error();
  console.log("Auth email key matches the bootstrap public key.");
} catch {
  problems.push("Check AUTH_EMAIL_KEYS_JSON and bootstrap key registration.");
}
if (sql.includes("__PROJECT_REF__"))
  problems.push("Bootstrap is unbound to a staging project.");
if (!missing.length) {
  try {
    const { identity } = stagingRuntime({ ...env, VERCEL: "1" });
    if (!sql.includes(identity)) throw Error();
  } catch {
    problems.push(
      "Check staging origin, identity, pooler, secrets and sandbox mode.",
    );
  }
  try {
    process.env.MAIL_FROM_ADDRESS = env.MAIL_FROM_ADDRESS; if (!parseSmtpSettings(env, true)) throw Error();
  } catch {
    problems.push("Invalid SMTP settings.");
  }
}
if (env.CLOUDINARY_URL) {
  try {
    credentialStore(env.CLOUDINARY_URL, async () => {
      throw Error();
    });
  } catch {
    problems.push("Invalid CLOUDINARY_URL.");
  }
}
if (env.SCANNER_ORIGIN || env.SCANNER_TOKEN) {
  try {
    httpsOrigin(env.SCANNER_ORIGIN);
    if ((env.SCANNER_TOKEN || "").length < 32) throw Error();
  } catch {
    problems.push("Invalid scanner configuration.");
  }
}
console.log(
  "Optional settings absent:",
  [
    "SCANNER_ORIGIN",
    "SCANNER_TOKEN",
    "CLOUDINARY_URL",
    "STRIPE_SECRET_KEY",
    "STRIPE_PUBLISHABLE_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_ACCOUNT_ID",
  ]
    .filter((k) => !env[k])
    .join(", ") || "none",
);
for (const p of problems) console.error(p);
if (problems.length) process.exitCode = 1;
else
  console.log(
    "Offline staging inputs validated. Connectivity and provider setup require separate checks.",
  );
