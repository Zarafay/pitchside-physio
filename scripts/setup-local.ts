import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { parse } from "dotenv";
import { homedir } from "node:os";
const dockerHost = `unix://${homedir()}/.colima/pitchside-local/docker.sock`;
const raw = execFileSync("npx", ["supabase", "status", "--output", "json"], {
  env: { ...process.env, DOCKER_HOST: dockerHost },
  stdio: ["ignore", "pipe", "pipe"],
}).toString();
const status = JSON.parse(raw.slice(raw.indexOf("{")));
const existing = fs.existsSync(".env.local")
  ? parse(fs.readFileSync(".env.local"))
  : {};
const runtimeURL = new URL(status.DB_URL);
let runtimePassword = randomBytes(32).toString("hex");
if (existing.DATABASE_URL) {
  const previous = new URL(existing.DATABASE_URL);
  if (
    previous.username === "pitchside_api" &&
    /^[a-f0-9]{64}$/.test(previous.password)
  )
    runtimePassword = previous.password;
}
runtimeURL.username = "pitchside_api";
runtimeURL.password = runtimePassword;
fs.writeFileSync(".env.admin.local", `DATABASE_URL=${status.DB_URL}\n`, {
  mode: 0o600,
});
fs.chmodSync(".env.admin.local", 0o600);
const values = {
  APP_ENV: "local",
  DATABASE_URL: runtimeURL.toString(),
  SUPABASE_URL: status.API_URL,
  SUPABASE_ANON_KEY: status.ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
  LOCAL_SMTP_PORT: "55425",
  RATE_LIMIT_SECRET:
    existing.RATE_LIMIT_SECRET || randomBytes(32).toString("hex"),
  PAYMENT_PROVIDER: existing.PAYMENT_PROVIDER || "local_simulator",
  STRIPE_WEBHOOK_SECRET:
    existing.STRIPE_WEBHOOK_SECRET ||
    `whsec_${randomBytes(32).toString("hex")}`,
  ...(existing.STRIPE_CANCELLATIONS_ENABLED
    ? { STRIPE_CANCELLATIONS_ENABLED: existing.STRIPE_CANCELLATIONS_ENABLED }
    : {}),
  ...(existing.STRIPE_REFUNDS_ENABLED
    ? { STRIPE_REFUNDS_ENABLED: existing.STRIPE_REFUNDS_ENABLED }
    : {}),
  ...(existing.STRIPE_PUBLISHABLE_KEY
    ? { STRIPE_PUBLISHABLE_KEY: existing.STRIPE_PUBLISHABLE_KEY }
    : {}),
  ...(existing.STRIPE_ACCOUNT_ID
    ? { STRIPE_ACCOUNT_ID: existing.STRIPE_ACCOUNT_ID }
    : {}),
  ...(existing.STRIPE_RECOVERY_ENABLED
    ? { STRIPE_RECOVERY_ENABLED: existing.STRIPE_RECOVERY_ENABLED }
    : {}),
  ...(existing.STRIPE_SECRET_KEY
    ? { STRIPE_SECRET_KEY: existing.STRIPE_SECRET_KEY }
    : {}),
};
for (const [key, value] of Object.entries(values))
  if (!value) throw new Error(`Supabase status is missing ${key}`);
fs.writeFileSync(
  ".env.local",
  Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n") + "\n",
  { mode: 0o600 },
);
fs.chmodSync(".env.local", 0o600);
console.log("Local environment written securely; credentials omitted.");
