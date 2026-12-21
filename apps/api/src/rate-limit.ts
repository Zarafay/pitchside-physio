import { requestAddress } from "./runtime-config.ts";
import { createHmac } from "node:crypto";
import type { RequestHandler } from "express";
import type { DB } from "./db.ts";

export function rateLimitKey(secret: string, scope: string, subject: string) {
  if (!/^[a-f0-9]{64}$/i.test(secret))
    throw new Error(
      "A stable 32-byte RATE_LIMIT_SECRET is required. Run npm run db:setup.",
    );
  return createHmac("sha256", Buffer.from(secret, "hex"))
    .update(JSON.stringify([scope, subject.replace(/^::ffff:/i, "")]))
    .digest("hex");
}

export async function consumeRateLimit(
  db: DB,
  key: string,
  capacity: number,
  windowSeconds = 60,
) {
  if (
    !Number.isInteger(capacity) ||
    capacity < 1 ||
    capacity > 100000 ||
    !Number.isInteger(windowSeconds) ||
    windowSeconds < 1 ||
    windowSeconds > 86400
  )
    throw new Error("Invalid rate limit policy.");
  // The conflicting row is locked by PostgreSQL. No process-local counter or
  // client clock participates. Capping denied counts avoids integer overflow.
  const { rows } = await db.query(
    `
    insert into private.rate_limit_buckets as b(key_hash,hits,expires_at)
    values($1,1,clock_timestamp()+make_interval(secs=>$3))
    on conflict(key_hash) do update set
      hits=case when b.expires_at<=clock_timestamp() then 1 else least(b.hits+1,$2+1) end,
      expires_at=case when b.expires_at<=clock_timestamp() then clock_timestamp()+make_interval(secs=>$3) else b.expires_at end
    returning hits<=$2 as allowed,greatest(0,$2-hits) as remaining,
      greatest(1,ceil(extract(epoch from expires_at-clock_timestamp())))::int as retry_after
  `,
    [key, capacity, windowSeconds],
  );
  return rows[0] as {
    allowed: boolean;
    remaining: number;
    retry_after: number;
  };
}

export async function pruneRateLimits(db: DB) {
  // Keep a small diagnostic window, with no raw IP/email/user identifier.
  // Bounded work and SKIP LOCKED allow multiple maintenance workers safely.
  await db.query(`delete from private.rate_limit_buckets where key_hash in (
    select key_hash from private.rate_limit_buckets
    where expires_at<clock_timestamp()-interval '24 hours'
    order by expires_at limit 1000 for update skip locked
  )`);
}

export function persistentRateLimiter(
  db: DB,
  secret: string,
  mode:
    | "ip"
    | "message"
    | "invitation"
    | "document"
    | "organisation"
    | "ownership"
    | "export"
    | "deletion"
    | "email_identity" = "ip",
): RequestHandler {
  rateLimitKey(secret, "configuration-check", "startup");
  return async (req, res, next) => {
    // Express routes are case-insensitive by default. The limiter must match
    // the same route variants or casing becomes a separate abuse budget.
    const path = req.path.toLowerCase();
    let scope: string, subject: string, capacity: number;
    if (mode === "email_identity") {
      const action =
        /^\/api\/v1\/me\/email\/(request|verify)\/?$/.exec(path)?.[1] ||
        (/^\/api\/v1\/me\/sessions\/[^/]+\/revoke\/?$/.test(path)
          ? "session-revoke"
          : /^\/api\/v1\/me\/security-activity\/[^/]+\/respond\/?$/.test(path)
            ? "security-activity"
            : undefined);
      if (req.method !== "POST" || !req.user || !action) return next();
      scope = `user:email-${action}:v1`;
      subject = req.user.id;
      capacity = action === "verify" ? 10 : 5;
    } else if (mode === "deletion") {
      if (
        req.method !== "POST" ||
        !req.user ||
        !/^\/api\/v1\/me\/deletion(?:\/[^/]+\/(?:cancel|confirm))?\/?$/.test(
          path,
        )
      )
        return next();
      scope = "user:deletion-confirm:v1";
      subject = req.user.id;
      capacity = 5;
    } else if (mode === "export") {
      if (
        req.method !== "POST" ||
        !req.user ||
        !/^\/api\/v1\/me\/exports(?:\/[^/]+\/download)?\/?$/.test(path)
      )
        return next();
      scope = "user:export-confirm:v1";
      subject = req.user.id;
      capacity = 5;
    } else if (mode === "ownership") {
      if (
        req.method !== "POST" ||
        !req.user ||
        !/^\/api\/v1\/organisations\/[^/]+\/ownership(?:\/[^/]+\/accept)?\/?$/.test(
          path,
        )
      )
        return next();
      scope = "user:ownership-confirm:v1";
      subject = req.user.id;
      capacity = 5;
    } else if (mode === "organisation") {
      if (
        req.method !== "POST" ||
        !req.user ||
        !/^\/api\/v1\/organisations\/?$/.test(path)
      )
        return next();
      scope = "user:organisation-create:v1";
      subject = req.user.id;
      capacity = 5;
    } else if (mode === "document") {
      if (
        req.method !== "POST" ||
        !req.user ||
        !/^\/api\/v1\/(credentials|me\/photo|admin\/content\/media|cases\/[^/]+\/files)\/?$/.test(
          path,
        )
      )
        return next();
      scope = "user:document:v1";
      subject = req.user.id;
      capacity = 5;
    } else if (mode === "invitation") {
      if (
        req.method !== "POST" ||
        !req.user ||
        !(
          /^\/api\/v1\/organisations\/[^/]+\/invite\/?$/.test(path) ||
          /^\/api\/v1\/organisations\/[^/]+\/invitations\/[^/]+\/resend\/?$/.test(
            path,
          )
        )
      )
        return next();
      scope = "user:invitation:v1";
      subject = req.user.id;
      capacity = 20;
    } else if (mode === "message") {
      if (
        req.method !== "POST" ||
        !(
          /^\/api\/v1\/conversations\/[^/]+\/messages\/?$/.test(path) ||
          /^\/api\/v1\/support\/?$/.test(path) ||
          /^\/api\/v1\/cases\/[^/]+\/evidence\/[^/]+\/reply\/?$/.test(path) ||
          /^\/api\/v1\/admin\/cases\/[^/]+\/evidence\/?$/.test(path)
        ) ||
        !req.user
      )
        return next();
      scope = "user:message:v1";
      subject = req.user.id;
      capacity = 30;
    } else {
      if (/^\/api\/health\/?$/.test(path)) return next();
      const category = path.startsWith("/api/auth/mfa")
        ? "mfa"
        : path.startsWith("/api/auth")
          ? "auth"
          : "api";
      scope = `ip:${category}:v1`;
      subject = requestAddress(req);
      capacity = category === "api" ? 300 : 30;
    }
    try {
      let budget = await consumeRateLimit(
        db,
        rateLimitKey(secret, scope, subject),
        capacity,
      );
      if (
        budget.allowed && mode === "ip" && process.env.VERCEL === "1" &&
        req.method === "POST" &&
        /^\/api\/auth\/(register|resend-verification|password-reset)\/?$/.test(path)
      ) {
        budget = await consumeRateLimit(
          db, rateLimitKey(secret, "ip:auth-mail:v1", subject), 10, 600,
        );
      }
      if (!budget.allowed) {
        res.setHeader("Retry-After", budget.retry_after);
        return res.status(429).json({
          error: `Too many requests. Try again in ${budget.retry_after} seconds.`,
          retry_after: budget.retry_after,
        });
      }
      next();
    } catch (error: any) {
      console.error("Rate limit storage unavailable", { code: error.code });
      res.setHeader("Retry-After", "5");
      res.status(503).json({
        error:
          "Request protection is temporarily unavailable. Try again shortly.",
        retry_after: 5,
      });
    }
  };
}
