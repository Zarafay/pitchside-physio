import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";

type Environment = Record<string, string | undefined>;
export const isVercel = process.env.VERCEL === "1";

export function httpsOrigin(value?: string) {
  try {
    const url = new URL(value ?? "");
    if (
      url.protocol === "https:" &&
      url.origin === value &&
      url.hostname.includes(".") &&
      !url.port &&
      !isIP(url.hostname) &&
      !url.hostname.endsWith(".localhost")
    )
      return url.origin;
  } catch {
    /* Never include untrusted URLs or connection strings in errors. */
  }
  throw Error(
    "APP_URL must be a canonical HTTPS origin without a trailing slash.",
  );
}

export function stagingRuntime(env: Environment) {
  if (
    env.VERCEL !== "1" ||
    env.APP_ENV !== "staging" ||
    env.PITCHSIDE_DB_CONTEXT ||
    env.LOCAL_WORKER_MODE ||
    env.LOCAL_SMTP_PORT ||
    env.AUTH_EMAIL_KEY_DIR
  )
    throw Error(
      "Only isolated Vercel staging is supported. Local and admin settings are forbidden.",
    );
  const origin = httpsOrigin(env.APP_URL);
  const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co$/.exec(
    env.SUPABASE_URL ?? "",
  )?.[1];
  if (
    !ref ||
    !env.SUPABASE_ANON_KEY ||
    !env.SUPABASE_SERVICE_ROLE_KEY ||
    env.SUPABASE_ANON_KEY === env.SUPABASE_SERVICE_ROLE_KEY
  )
    throw Error("Staging requires separate hosted Supabase credentials.");
  let db: URL;
  try {
    db = new URL(env.DATABASE_URL ?? "");
  } catch {
    throw Error("Invalid staging DATABASE_URL.");
  }
  // LISTEN and pg_advisory_lock require session affinity. Derive the query pool separately.
  if (
    db.protocol !== "postgresql:" ||
    db.username !== "pitchside_api." + ref ||
    !db.password ||
    !/^[a-z0-9-]+\.pooler\.supabase\.com$/.test(db.hostname) ||
    db.port !== "5432" ||
    db.pathname !== "/postgres" ||
    db.search ||
    db.hash
  )
    throw Error(
      "Use a restricted Supabase session pooler URL for the same project on port 5432.",
    );
  const secrets = [env.RATE_LIMIT_SECRET, env.CRON_SECRET, env.WORKER_SECRET];
  if (
    secrets.some((v) => !/^[a-f0-9]{64}$/i.test(v ?? "")) ||
    new Set(secrets).size !== secrets.length
  )
    throw Error(
      "Staging needs three separate 32-byte hex secrets for rate limiting, cron and workers.",
    );
  if (
    env.PAYMENT_PROVIDER !== "stripe_test" ||
    Object.entries(env).some(
      ([k, v]) =>
        k.startsWith("STRIPE_") && /^(?:sk|rk|pk)_live_/.test(v ?? ""),
    )
  )
    throw Error("Only Stripe sandbox mode is permitted in staging.");
  return { origin, identity: "pitchside-physio-staging-" + ref };
}

export const appOrigin = isVercel
  ? httpsOrigin(process.env.APP_URL)
  : "http://localhost:3008";

export function requestAddress(request: IncomingMessage, hosted = isVercel) {
  if (!hosted) return request.socket.remoteAddress || "unknown";
  const ip = request.headers["x-vercel-forwarded-for"];
  return typeof ip === "string" && isIP(ip) ? ip : "unknown";
}
