import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { user, type User } from "../auth.ts";
import { one, pool, transaction, ensure, AppError, type DB } from "../db.ts";
import { emit, audit } from "../events.ts";
import { consumeRateLimit, rateLimitKey } from "../rate-limit.ts";
import { stableConnectDestinations } from "./connect-destinations.ts";
import {
  connectConfigured,
  connectSnapshot,
  StripeConnectProvider,
  type ConnectProvider,
} from "./connect-provider.ts";

async function practitioner(db: DB, u: User) {
  const p = await one(
    db,
    "select id from public.profiles where id=$1 and is_practitioner and account_state='active' and verification_status<>'suspended' for share",
    [u.id],
  );
  ensure(p, 403, "An active practitioner account is required.");
}
export async function readConnectAccount(u: User) {
  return transaction(async (db) => {
    await practitioner(db, u);
    const a = await one(
      db,
      `select state,details_submitted,payouts_enabled,transfers_active,requirements_due,pending_verification,checked_at,
      synced_generation=generation and sync_error is null and checked_at>clock_timestamp()-interval '1 day' current,
      account_id is not null linked,create_error,sync_error from private.connect_accounts where user_id=$1`,
      [u.id],
    );
    return {
      available: connectConfigured(),
      mode: "stripe_test",
      account: a ?? null,
    };
  });
}
export async function prepareConnectAccount(
  u: User,
  provider: ConnectProvider = new StripeConnectProvider(),
) {
  const claim = await transaction(async (db) => {
    await practitioner(db, u);
    await db.query(
      "insert into private.connect_accounts(user_id,platform_id) values($1,$2) on conflict(user_id) do nothing",
      [u.id, provider.platformId],
    );
    const a = await one(
      db,
      "select *,create_lease_until>clock_timestamp() leased,create_started_at<clock_timestamp()-interval '23 hours' aged from private.connect_accounts where user_id=$1 for update",
      [u.id],
    );
    ensure(
      a.platform_id === provider.platformId,
      409,
      "Payout provider changed. Support must review the account mapping.",
    );
    if (a.account_id) return a;
    ensure(
      !a.leased,
      409,
      "Payout setup is already being prepared. Refresh shortly.",
    );
    // Beyond the provider's idempotency retention window, never risk another account creation.
    if (a.aged) {
      await db.query(
        "update private.connect_accounts set create_error='review_required' where id=$1",
        [a.id],
      );
      return { ...a, review: true };
    }
    return one(
      db,
      `update private.connect_accounts set create_started_at=coalesce(create_started_at,clock_timestamp()),create_token=$2,create_lease_until=clock_timestamp()+interval '60 seconds',create_error=null where id=$1 returning *`,
      [a.id, randomUUID()],
    );
  });
  ensure(
    !claim.review,
    409,
    "Payout setup needs reconciliation before it can be retried. Contact support.",
  );
  if (claim.account_id) return claim;
  let a: ReturnType<typeof connectSnapshot>;
  try {
    await provider.verifyPlatform();
    a = connectSnapshot(await provider.createAccount(claim.id), claim.id);
    ensure(
      a.account_id !== provider.platformId,
      409,
      "Invalid connected account mapping.",
    );
  } catch {
    await pool.query(
      "update private.connect_accounts set create_error='unconfirmed',create_token=null,create_lease_until=null where id=$1 and create_token=$2",
      [claim.id, claim.create_token],
    );
    throw new AppError(
      503,
      "Payout setup could not be confirmed. Retry this same account setup; do not create another account.",
    );
  }
  return transaction(async (db) => {
    // Preserve the financial mapping even if access was revoked during the external request.
    const saved = await one(
      db,
      `update private.connect_accounts set account_id=$3,create_token=null,create_lease_until=null,create_error=null,next_sync_at=clock_timestamp()
      where id=$1 and create_token=$2 and create_lease_until>clock_timestamp() and account_id is null returning *`,
      [claim.id, claim.create_token, a.account_id],
    );
    ensure(
      saved,
      409,
      "Payout setup response expired. Retry to reconcile the same account.",
    );
    await db.query(
      "update private.connect_webhooks set applied_at=clock_timestamp() where platform_id=$1 and account_id=$2 and applied_at is null",
      [provider.platformId, a.account_id],
    );
    await audit(db, u.id, "connect.account_linked", saved.id);
    return saved;
  });
}
export async function connectOnboarding(u: User, provider?: ConnectProvider) {
  await transaction((db) => practitioner(db, u));
  provider ??= new StripeConnectProvider();
  const a = await prepareConnectAccount(u, provider);
  await transaction((db) => practitioner(db, u));
  await provider.verifyPlatform();
  const link = await provider.createLink(a.account_id);
  const url = new URL(link.url);
  ensure(
    url.protocol === "https:" &&
      url.hostname === "connect.stripe.com" &&
      !url.username &&
      !url.password &&
      !url.port &&
      Number.isSafeInteger(link.expires_at) &&
      link.expires_at > Date.now() / 1000,
    502,
    "Provider returned an invalid onboarding link.",
  );
  await transaction((db) => practitioner(db, u));
  return { url: link.url, expires_at: link.expires_at, mode: "stripe_test" };
}
export async function requestConnectRefresh(u: User) {
  return transaction(async (db) => {
    await practitioner(db, u);
    const a = await one(
      db,
      `update private.connect_accounts set generation=generation+1,sync_attempts=0,next_sync_at=clock_timestamp(),sync_error=null
      where user_id=$1 and account_id is not null returning id`,
      [u.id],
    );
    ensure(a, 409, "Start payout setup before refreshing its status.");
    return { queued: true };
  });
}
export async function claimConnectSync(platformId: string, id?: string) {
  return transaction(async (db) => {
    const a = await one(
      db,
      `select a.* from private.connect_accounts a join public.profiles p on p.id=a.user_id
      where a.platform_id=$1 and a.account_id is not null and p.account_state='active' and p.is_practitioner and p.verification_status<>'suspended'
      and (a.synced_generation<a.generation or a.checked_at<clock_timestamp()-interval '6 hours' or a.checked_at is null)
      and a.sync_attempts<6 and a.next_sync_at<=clock_timestamp() and (a.sync_lease_until is null or a.sync_lease_until<=clock_timestamp())
      and ($2::uuid is null or a.id=$2) order by a.next_sync_at,a.id for update of a skip locked limit 1`,
      [platformId, id ?? null],
    );
    if (!a) return null;
    return one(
      db,
      `update private.connect_accounts set sync_token=$2,sync_lease_until=clock_timestamp()+interval '45 seconds',sync_attempts=sync_attempts+1 where id=$1 returning *`,
      [a.id, randomUUID()],
    );
  });
}
export async function syncConnectAccount(
  claim: any,
  provider: ConnectProvider,
) {
  let snapshot: ReturnType<typeof connectSnapshot>;
  let destinations: Awaited<ReturnType<typeof stableConnectDestinations>>;
  try {
    ensure(
      provider.platformId === claim.platform_id,
      409,
      "Provider account mismatch.",
    );
    await provider.verifyPlatform();
    snapshot = connectSnapshot(
      await provider.retrieveAccount(claim.account_id),
      claim.id,
      claim.account_id,
    );
    destinations = await stableConnectDestinations(provider, claim.account_id);
  } catch (error: any) {
    await pool.query(
      `update private.connect_accounts set sync_error=case when generation=$4 then $3 else null end,sync_token=null,sync_lease_until=null,next_sync_at=case when generation=$4 then clock_timestamp()+least(3600,30*power(2,sync_attempts-1))*interval '1 second' else clock_timestamp() end
      where id=$1 and sync_token=$2 and sync_lease_until>clock_timestamp()`,
      [
        claim.id,
        claim.sync_token,
        error?.status === 409 || error?.name === "ZodError"
          ? "invalid_account"
          : "unavailable",
        claim.generation,
      ],
    );
    return false;
  }
  return transaction(async (db) => {
    const p = await one(
      db,
      "select id from public.profiles where id=$1 and account_state='active' and is_practitioner and verification_status<>'suspended' for share",
      [claim.user_id],
    );
    const a = await one(
      db,
      "select *,sync_lease_until>clock_timestamp() leased from private.connect_accounts where id=$1 for update",
      [claim.id],
    );
    if (!a || a.sync_token !== claim.sync_token || !a.leased) return false;
    if (!p || a.generation !== claim.generation) {
      await db.query(
        "update private.connect_accounts set sync_token=null,sync_lease_until=null,next_sync_at=clock_timestamp() where id=$1",
        [a.id],
      );
      return false;
    }
    const changed = a.state !== snapshot.state;
    const version = a.version + (changed ? 1 : 0);
    const destinationChange = await one(
      db,
      "select private.record_connect_destinations($1,$2,$3,$4,$5) receipt_id",
      [
        a.id,
        claim.sync_token,
        claim.generation,
        destinations.digest,
        destinations.count,
      ],
    );
    if (destinationChange.receipt_id) {
      await emit(
        db,
        "payout.details_changed",
        "connect_destination_change",
        destinationChange.receipt_id,
        null,
        [a.user_id],
      );
      await audit(
        db,
        null,
        "payout.details_changed",
        destinationChange.receipt_id,
      );
    }
    await db.query(
      `update private.connect_accounts set state=$2,version=$3,details_submitted=$4,payouts_enabled=$5,transfers_active=$6,requirements_due=$7,pending_verification=$8,disabled=$9,
      synced_generation=generation,checked_at=clock_timestamp(),sync_token=null,sync_lease_until=null,sync_attempts=0,sync_error=null,next_sync_at=clock_timestamp()+interval '6 hours' where id=$1`,
      [
        a.id,
        snapshot.state,
        version,
        snapshot.details_submitted,
        snapshot.payouts_enabled,
        snapshot.transfers_active,
        snapshot.requirements_due,
        snapshot.pending_verification,
        snapshot.disabled,
      ],
    );
    if (changed) {
      const t = await one(
        db,
        "insert into private.connect_transitions(connect_id,version,state) values($1,$2,$3) returning id",
        [a.id, version, snapshot.state],
      );
      if (snapshot.state === "ready")
        await emit(
          db,
          "connect.ready",
          "connect_transition",
          t.id,
          null,
          [a.user_id],
          { version },
        );
      if (snapshot.state === "action_required")
        await emit(
          db,
          "connect.action_required",
          "connect_transition",
          t.id,
          null,
          [a.user_id],
          { version },
        );
    }
    return true;
  });
}
export async function processConnectAccounts(provider?: ConnectProvider) {
  if (!provider && !connectConfigured()) return 0;
  const p = provider ?? new StripeConnectProvider();
  await applyConnectInvalidations(p.platformId);
  for (let n = 0; n < 5; n++) {
    const a = await claimConnectSync(p.platformId);
    if (!a) return n;
    await syncConnectAccount(a, p);
  }
  return 5;
}

export async function applyConnectInvalidations(platformId: string) {
  const pending = (
    await pool.query(
      `select w.id,a.id connect_id,a.user_id from private.connect_webhooks w join private.connect_accounts a
    on a.platform_id=w.platform_id and a.account_id=w.account_id where w.applied_at is null and w.platform_id=$1 order by w.received_at,w.id limit 100`,
      [platformId],
    )
  ).rows;
  for (const w of pending)
    await transaction(async (db) => {
      await db.query("select id from public.profiles where id=$1 for share", [
        w.user_id,
      ]);
      await db.query(
        "select id from private.connect_accounts where id=$1 for update",
        [w.connect_id],
      );
      const applied = await one(
        db,
        "update private.connect_webhooks set applied_at=clock_timestamp() where id=$1 and applied_at is null returning id",
        [w.id],
      );
      if (applied)
        await db.query(
          "update private.connect_accounts set generation=generation+1,sync_attempts=0,next_sync_at=clock_timestamp(),sync_error=null where id=$1",
          [w.connect_id],
        );
    });
}
export function connectAccountRoutes(app: Express) {
  const command = async (req: Parameters<typeof user>[0]) => {
    const u = user(req);
    await transaction((db) => practitioner(db, u));
    z.object({})
      .strict()
      .parse(req.body ?? {});
    const budget = await consumeRateLimit(
      pool,
      rateLimitKey(
        process.env.RATE_LIMIT_SECRET!,
        "user:connect-command:v1",
        u.id,
      ),
      10,
      60,
    );
    ensure(
      budget.allowed,
      429,
      "Too many payout setup requests. Please wait a minute and try again.",
    );
    return u;
  };
  app.get("/api/v1/payout-account", async (req, res) =>
    res.json(await readConnectAccount(user(req))),
  );
  app.post("/api/v1/payout-account/onboarding", async (req, res) => {
    const u = await command(req);
    ensure(
      u.auth_email_verified,
      403,
      "Verify your email before setting up payouts.",
    );
    res.json(await connectOnboarding(u));
  });
  app.post("/api/v1/payout-account/refresh", async (req, res) =>
    res.json(await requestConnectRefresh(await command(req))),
  );
}
