import { liveWorkspaceSession } from "../workspace-session.ts";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { readMarketplacePolicy } from "../marketplace-settings.ts";
import { one, transaction, ensure, AppError, type DB } from "../db.ts";
import type { User } from "../auth.ts";
import { getJob, manages } from "../domain.ts";
import { advertCanRenew } from "../advert-lifecycle.ts";
import {
  StripeAdvertProvider,
  type AdvertProvider,
} from "./advert-provider.ts";

const command = z
  .object({
    expected_cycle: z.number().int().min(0),
    expected_version: z.number().int().positive(),
    requested_application_deadline: z.iso.datetime().nullable().default(null),
  })
  .strict();
type Actor = User & { auth_session_id: string };
async function authority(db: DB, u: Actor, j: any) {
  const p = await one(
    db,
    "select * from public.profiles where id=$1 for share",
    [u.id],
  );
  const session = await one(
    db,
    "select * from private.active_auth_session($1,$2)",
    [u.auth_session_id, u.id],
  );
  ensure(
    p?.account_state === "active" &&
      p.verification_status !== "suspended" &&
      session,
    403,
    "Current advertiser access is required.",
  );
  ensure(
    (!p.is_admin &&
      !(await one(
        db,
        "select 1 from private.staff_access where user_id=$1 and cardinality(permissions)>0",
        [u.id],
      ))) ||
      (await liveWorkspaceSession(db, u.auth_session_id, u.id)),
    403,
    "Current workspace session required.",
  );
  ensure(
    await manages(db, p, j),
    403,
    "Only a current advertiser may start checkout.",
  );
}
async function available(
  db: DB,
  j: any,
  cycle: number,
  version: number,
  cutoff: string | null,
) {
  const now = (await one(db, "select clock_timestamp() now")).now;
  ensure(
    j.cover_type !== "fixture" &&
      !j.removed_at &&
      new Date(j.ends_at) > now &&
      j.version === version &&
      j.advert_cycle === cycle,
    409,
    "The advert changed. Review its current details before paying.",
  );
  ensure(
    cycle === 0 ? j.status === "awaiting_payment" : advertCanRenew(j, now),
    409,
    "This advert period cannot be purchased.",
  );
  ensure(
    !cutoff ||
      (+new Date(cutoff) > +now && +new Date(cutoff) <= +new Date(j.ends_at)),
    409,
    "The application cutoff is no longer available.",
  );
  ensure(
    !(await one(
      db,
      "select 1 from public.payments where job_id=$1 and kind='advert' and status='paid' and idempotency_key=any($2::text[])",
      [
        j.id,
        [
          `advert:${j.id}:cycle:${cycle + 1}`,
          ...(cycle === 0 ? [`advert:${j.id}`] : []),
        ],
      ],
    )),
    409,
    "This advert period already has a payment.",
  );
}
const iso = (value: any) => (value ? new Date(value).toISOString() : null);
async function hold(db: DB, id: string, reason: string) {
  await db.query(
    "update private.advert_payment_orders set status='review_required',review_reason=$2,claim_token=null,lease_until=null,updated_at=clock_timestamp() where id=$1 and status in('creating','pending')",
    [id, reason],
  );
}

/** Checkout preparation only: neither a client result nor a retrieved intent
 * publishes an advert. The signed settlement path must be wired before exposing
 * this service from a production HTTP route or enabling its public capability. */
export async function prepareAdvertOrder(
  u: Actor,
  jobId: string,
  input: unknown,
  provider: AdvertProvider = new StripeAdvertProvider(),
) {
  const v = command.parse(input);
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(provider.accountId),
    503,
    "Advert provider account is unavailable.",
  );
  const claim = await transaction(async (db) => {
    await db.query(
      "select pg_advisory_xact_lock_shared(hashtextextended('advert-payer:'||$1,0))",
      [u.id],
    );
    const j = await getJob(db, jobId, true);
    await authority(db, u, j);
    const cutoff =
      v.expected_cycle === 0
        ? iso(j.requested_application_deadline)
        : v.requested_application_deadline;
    ensure(
      v.expected_cycle !== 0 ||
        v.requested_application_deadline === null ||
        v.requested_application_deadline === cutoff,
      409,
      "Initial application cutoff must match the advert.",
    );
    await available(db, j, v.expected_cycle, v.expected_version, cutoff);
    let order = await one(
      db,
      "select *,lease_until>clock_timestamp() leased from private.advert_payment_orders where job_id=$1 and target_cycle=$2 for update",
      [j.id, v.expected_cycle + 1],
    );
    const policy = await readMarketplacePolicy(db);
    if (!order)
      order = await one(
        db,
        `insert into private.advert_payment_orders(job_id,payer_id,target_cycle,job_version,amount,currency,duration_days,policy_version,requested_application_deadline,platform_id,advert_title)
      values($1,$2,$3,$4,$5,'eur',$6,$7,$8,$9,$10) returning *`,
        [
          j.id,
          u.id,
          v.expected_cycle + 1,
          v.expected_version,
          policy.advertPriceMinor,
          policy.advertDurationDays,
          policy.version,
          cutoff,
          provider.accountId,
          j.title,
        ],
      );
    ensure(
      order.payer_id === u.id,
      403,
      "Only the original payer may resume this advert order.",
    );
    ensure(
      order.platform_id === provider.accountId &&
        order.job_version === v.expected_version &&
        iso(order.requested_application_deadline) === cutoff,
      409,
      "The existing advert order has different details. Reconciliation is required.",
    );
    ensure(
      ["creating", "pending"].includes(order.status),
      409,
      "This advert order requires review or has already been processed.",
    );
    ensure(
      !order.leased,
      409,
      "Checkout preparation is in progress. Retry this same advert shortly.",
    );
    const expired = await one(
      db,
      "select 1 from private.advert_payment_orders where id=$1 and provider_object_id is null and create_started_at<=clock_timestamp()-interval '23 hours'",
      [order.id],
    );
    if (expired) {
      await hold(db, order.id, "idempotency_window_expired");
      return null;
    }
    return one(
      db,
      "update private.advert_payment_orders set create_started_at=coalesce(create_started_at,clock_timestamp()),claim_token=$2,lease_until=clock_timestamp()+interval '90 seconds',updated_at=clock_timestamp() where id=$1 returning *",
      [order.id, randomUUID()],
    );
  });
  ensure(
    claim,
    409,
    "The original payment response is uncertain. Reconciliation is required before another charge.",
  );
  let intent;
  try {
    await provider.verifyAccount();
    await transaction(async (db) => {
      const j = await getJob(db, jobId, true);
      await authority(db, u, j);
      await available(
        db,
        j,
        v.expected_cycle,
        v.expected_version,
        iso(claim.requested_application_deadline),
      );
      const current = await one(
        db,
        "select claim_token,lease_until>clock_timestamp() leased from private.advert_payment_orders where id=$1 for update",
        [claim.id],
      );
      ensure(
        current.claim_token === claim.claim_token && current.leased,
        409,
        "Advert checkout preparation changed. Retry the same order.",
      );
    });
    intent = claim.provider_object_id
      ? await provider.retrieveIntent(claim.provider_object_id)
      : await provider.createIntent(claim);
  } catch (error) {
    await transaction(async (db) => {
      await getJob(db, jobId, true);
      await db.query(
        "update private.advert_payment_orders set claim_token=null,lease_until=null,updated_at=clock_timestamp() where id=$1 and claim_token=$2",
        [claim.id, claim.claim_token],
      );
    });
    if (error instanceof AppError && [403, 409].includes(error.status))
      throw error;
    throw new AppError(
      503,
      "The provider response is uncertain. Retry this same advert order; do not create another payment.",
    );
  }
  const valid =
    intent?.livemode === false &&
    (!claim.provider_object_id || intent.id === claim.provider_object_id) &&
    /^pi_[A-Za-z0-9_]+$/.test(intent.id) &&
    intent.amount === claim.amount &&
    intent.currency === claim.currency &&
    intent.metadata?.advert_order_id === claim.id &&
    intent.metadata?.job_id === jobId &&
    [
      "requires_payment_method",
      "requires_confirmation",
      "requires_action",
      "processing",
      "succeeded",
      "canceled",
    ].includes(intent.status);
  if (!valid) {
    await transaction(async (db) => {
      await getJob(db, jobId, true);
      const current = await one(
        db,
        "select claim_token from private.advert_payment_orders where id=$1 for update",
        [claim.id],
      );
      if (current.claim_token === claim.claim_token)
        await hold(db, claim.id, "response_mismatch");
    });
    throw new AppError(
      502,
      "The provider returned unexpected advert payment evidence. Reconciliation is required.",
    );
  }
  // Preserve a verified immutable mapping even if permissions changed while the
  // provider was working; a later signed event must still be reconcilable.
  await transaction(async (db) => {
    await getJob(db, jobId, true);
    const order = await one(
      db,
      "select * from private.advert_payment_orders where id=$1 for update",
      [claim.id],
    );
    ensure(
      !order.provider_object_id || order.provider_object_id === intent.id,
      409,
      "Advert payment mapping changed. Reconciliation required.",
    );
    await db.query(
      `update private.advert_payment_orders set provider_object_id=$2,
      status=case when status='creating' then 'pending' else status end,
      provider_status=case when claim_token=$3 then $4 else provider_status end,
      lease_until=case when claim_token=$3 then null else lease_until end,
      claim_token=case when claim_token=$3 then null else claim_token end,updated_at=clock_timestamp() where id=$1`,
      [order.id, intent.id, claim.claim_token, intent.status],
    );
  });
  await transaction(async (db) => {
    const j = await getJob(db, jobId, true);
    await authority(db, u, j);
    await available(
      db,
      j,
      v.expected_cycle,
      v.expected_version,
      iso(claim.requested_application_deadline),
    );
    const order = await one(
      db,
      "select * from private.advert_payment_orders where id=$1 for update",
      [claim.id],
    );
    ensure(
      order.status === "pending" &&
        !order.claim_token &&
        order.provider_status === intent.status &&
        intent.status !== "canceled",
      409,
      "Advert payment changed. Review its current status.",
    );
  });
  const submitted = ["processing", "succeeded"].includes(intent.status);
  ensure(
    submitted ||
      (typeof intent.client_secret === "string" &&
        intent.client_secret.startsWith(`${intent.id}_secret_`)),
    502,
    "The provider did not return usable advert checkout. Retry this same order.",
  );
  return {
    order_id: claim.id,
    job_id: jobId,
    cycle: claim.target_cycle,
    amount: claim.amount,
    currency: claim.currency,
    provider: "stripe_test",
    status: intent.status,
    client_secret: submitted ? null : intent.client_secret,
    publication_confirmed: false,
  };
}
