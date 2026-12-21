import { financeAuthority } from "../finance-access.ts";
import Stripe from "stripe";
import { randomUUID } from "node:crypto";
import { ensure, one, rows, pool, transaction, type DB } from "../db.ts";
import { admins, audit, emit } from "../events.ts";
import type { User } from "../auth.ts";

export const refundRequestPolicy = {
  leaseSeconds: 45,
  maxFailures: 5,
  retryHours: 20,
  pageSize: 20,
};
export interface RefundResult {
  id: string;
  payment_intent: string | { id: string } | null;
  amount: number;
  currency: string;
  status: string | null;
  metadata: Record<string, string> | null;
  livemode?: boolean;
}
export interface RefundProvider {
  accountId: string;
  verifyAccount(): Promise<void>;
  createRefund(request: {
    id: string;
    payment_intent: string;
    amount: number;
  }): Promise<RefundResult>;
  retrieveRefund(id: string): Promise<RefundResult>;
}
export function refundsConfigured() {
  return (
    process.env.STRIPE_REFUNDS_ENABLED === "true" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "")
  );
}
export class StripeRefundProvider implements RefundProvider {
  readonly accountId: string;
  private client: Stripe;
  constructor(httpClient?: ReturnType<typeof Stripe.createFetchHttpClient>) {
    ensure(
      refundsConfigured(),
      503,
      "Sandbox refund dispatch is not configured.",
    );
    this.accountId = process.env.STRIPE_ACCOUNT_ID!;
    this.client = new Stripe(process.env.STRIPE_SECRET_KEY!, {
      maxNetworkRetries: 0,
      timeout: 10000,
      ...(httpClient ? { httpClient } : {}),
    });
  }
  async verifyAccount() {
    ensure(
      (await this.client.accounts.retrieveCurrent()).id === this.accountId,
      409,
      "Provider account mismatch.",
    );
  }
  async createRefund(r: {
    id: string;
    payment_intent: string;
    amount: number;
  }) {
    return this.client.refunds.create(
      {
        payment_intent: r.payment_intent,
        amount: r.amount,
        metadata: { pitchside_refund_request: r.id },
      },
      { idempotencyKey: `pitchside:refund:${r.id}` },
    );
  }
  async retrieveRefund(id: string) {
    return this.client.refunds.retrieve(id);
  }
}
async function currentAdmin(db: DB, id: string) {
  return !!(await one(
    db,
    "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'finance')",
    [id],
  ));
}
async function context(db: DB, id: string, lock = false) {
  const b = await one(
    db,
    `select * from public.bookings where id=$1${lock ? " for update" : ""}`,
    [id],
  );
  ensure(b, 404, "Booking not found.");
  const a = await one(
    db,
    "select * from private.payment_attempts where booking_id=$1 and provider='stripe_test'",
    [id],
  );
  const captured = a?.provider_object_id
    ? await one(
        db,
        "select amount from public.payments where idempotency_key=$1 and kind='fixture' and provider='stripe_test' and status='paid'",
        [`stripe_test:${a.provider_object_id}:captured`],
      )
    : null;
  const totals = await one(
    db,
    `select
    (select coalesce(sum(amount),0)::int from public.payments where booking_id=$1 and provider='stripe_test' and kind='refund') refunded,
    (select coalesce(sum(amount),0)::int from private.provider_refunds where attempt_id=$2 and status in('pending','requires_action')) pending`,
    [id, a?.id || null],
  );
  const active = await one(
    db,
    "select id from private.refund_requests where booking_id=$1 and status in('queued','dispatching','submitted','held')",
    [id],
  );
  const chargeback = await one(
    db,
    "select 1 from private.provider_disputes where attempt_id=$1",
    [a?.id || null],
  );
  const transferReserved = await one(
    db,
    "select 1 from private.practitioner_transfers where booking_id=$1 and status<>'cancelled' and amount_reversed<amount",
    [id],
  );
  const remaining = Math.max(
    0,
    (captured?.amount || 0) - totals.refunded - totals.pending,
  );
  const reason =
    b.payment_provider !== "stripe_test"
      ? "Use the local simulator for this booking."
      : !captured || captured.amount !== a.amount
        ? "A verified capture is required before requesting a refund."
        : transferReserved
          ? "Practitioner transfer is reserved or uncertain. Cancel an unsent instruction or reconcile its settlement before refunding."
          : ["released", "paid"].includes(b.payout_status)
            ? "Practitioner settlement must be reconciled before refunding this payment."
            : chargeback
              ? "Chargeback-linked payments need separate reconciliation before a refund."
              : active
                ? "An unresolved refund request already exists. Review that request before creating another."
                : !remaining
                  ? "No unreserved captured amount remains to refund."
                  : null;
  return {
    b,
    a,
    remaining,
    refunded: totals.refunded,
    pending: totals.pending,
    reason,
    active,
    transferReserved,
  };
}
const publicFields =
  "id,amount,currency,reason,status,provider_refund_id,candidate_refund_id,attempts,revision,error,first_attempt_at,created_at,updated_at";
export async function refundRequests(id: string, before?: string) {
  const c = await context(pool, id);
  const cursor = before
    ? await one(
        pool,
        "select created_at::text,id from private.refund_requests where id=$1 and booking_id=$2",
        [before, id],
      )
    : null;
  ensure(!before || cursor, 400, "Invalid refund history cursor.");
  const page = await rows(
    pool,
    `select ${publicFields} from private.refund_requests where booking_id=$1
    and ($2::timestamptz is null or (created_at,id)<($2::timestamptz,$3::uuid)) order by created_at desc,id desc limit 21`,
    [id, cursor?.created_at || null, cursor?.id || null],
  );
  return {
    booking_id: id,
    refundable_amount: c.remaining,
    refunded_amount: c.refunded,
    provider_pending_amount: c.pending,
    can_request: !c.reason,
    unavailable_reason: c.reason,
    dispatch_enabled: refundsConfigured(),
    currency: "eur",
    requests: page.slice(0, 20),
    next_cursor: page.length > 20 ? page[19].id : null,
  };
}
export async function requestRefund(
  u: User,
  id: string,
  input: {
    request_id: string;
    amount: number;
    expected_remaining: number;
    reason: string;
  },
) {
  return transaction(async (db) => {
    const c = await context(db, id, true);
    await financeAuthority(db, u.id, u.auth_session_id);
    const old = await one(
      db,
      "select * from private.refund_requests where id=$1",
      [input.request_id],
    );
    if (old) {
      ensure(
        old.booking_id === id &&
          old.requested_by === u.id &&
          old.amount === input.amount &&
          old.reason === input.reason,
        409,
        "Request identifier belongs to a different refund instruction.",
      );
      return { id: old.id, status: old.status };
    }
    ensure(!c.reason, 409, c.reason || "Refund unavailable.");
    ensure(
      Number.isSafeInteger(input.amount) &&
        input.amount > 0 &&
        input.amount <= c.remaining &&
        input.expected_remaining === c.remaining,
      409,
      "Refundable amount changed. Refresh before requesting a refund.",
    );
    let support = await one(
      db,
      "select id from public.cases where booking_id=$1 and status<>'resolved' order by created_at,id limit 1",
      [id],
    );
    if (!support)
      support = await one(
        db,
        "insert into public.cases(booking_id,category,description,source) values($1,'refund_review','Administrator refund requested. Cover and practitioner settlement require separate review.','provider') returning id",
        [id],
      );
    await db.query(
      "insert into private.refund_requests(id,booking_id,attempt_id,case_id,requested_by,authorized_by,amount,currency,reason) values($1,$2,$3,$4,$5,$5,$6,$7,$8)",
      [
        input.request_id,
        id,
        c.a.id,
        support.id,
        u.id,
        input.amount,
        c.a.currency,
        input.reason,
      ],
    );
    await db.query(
      "update public.bookings set payout_status='paused',status=case when status in('confirmed','awaiting_completion','completed') then 'disputed' else status end where id=$1",
      [id],
    );
    await audit(db, u.id, "refund.requested", input.request_id, {
      booking_id: id,
      amount: input.amount,
      reason: input.reason,
    });
    await emit(
      db,
      "refund.requested",
      "booking",
      id,
      u.id,
      [c.b.payer_id, ...(await admins(db, "finance"))],
      { refund_request_id: input.request_id, refund_revision: 1 },
    );
    return { id: input.request_id, status: "queued" };
  });
}
async function hold(db: DB, r: any, reason: string) {
  await db.query(
    "update private.refund_requests set status='held',claim_token=null,lease_until=null,error=$2,updated_at=now() where id=$1",
    [r.id, reason],
  );
  await emit(
    db,
    "refund.request_held",
    "booking",
    r.booking_id,
    null,
    await admins(db, "finance"),
    { refund_request_id: r.id, refund_revision: r.revision },
  );
}
export async function claimRefund(db: DB, accountId: string) {
  ensure(
    /^acct_[A-Za-z0-9_]+$/.test(accountId),
    400,
    "Invalid provider account.",
  );
  const hint = await one(
    db,
    "select id,booking_id from private.refund_requests where (status='queued' and next_attempt_at<=now()) or (status='dispatching' and lease_until<=now()) order by created_at,id limit 1",
  );
  if (!hint) return null;
  const c = await context(db, hint.booking_id, true);
  const r = await one(
    db,
    "select *,clock_timestamp() now from private.refund_requests where id=$1 for update",
    [hint.id],
  );
  if (
    !r ||
    !["queued", "dispatching"].includes(r.status) ||
    (r.status === "dispatching" && r.lease_until > r.now) ||
    (r.status === "queued" && r.next_attempt_at > r.now)
  )
    return null;
  const support = await one(db, "select status from public.cases where id=$1", [
    r.case_id,
  ]);
  const blocked = c.transferReserved
    ? "practitioner_transfer_reserved"
    : (r.account_id && r.account_id !== accountId) ||
        (c.a?.provider_account_id && c.a.provider_account_id !== accountId)
      ? "provider_account_changed"
      : !(await currentAdmin(db, r.authorized_by))
        ? "requesting_admin_no_longer_authorized"
        : support?.status === "resolved"
          ? "case_resolved_before_dispatch"
          : c.b.payment_provider !== "stripe_test" ||
              ["paid", "released"].includes(c.b.payout_status)
            ? "settlement_context_changed"
            : (await one(
                  db,
                  "select 1 from private.provider_disputes where attempt_id=$1",
                  [r.attempt_id],
                ))
              ? "chargeback_requires_reconciliation"
              : !r.first_attempt_at && r.amount > c.remaining
                ? "refundable_amount_changed"
                : !r.provider_refund_id &&
                    !r.candidate_refund_id &&
                    r.first_attempt_at &&
                    r.now.getTime() - r.first_attempt_at.getTime() >=
                      refundRequestPolicy.retryHours * 3600000
                  ? "idempotency_window_expired"
                  : null;
  if (blocked) {
    await hold(db, r, blocked);
    return null;
  }
  return one(
    db,
    `update private.refund_requests set status='dispatching',account_id=coalesce(account_id,$2),claim_token=$3,
    lease_until=clock_timestamp()+interval '45 seconds',first_attempt_at=coalesce(first_attempt_at,clock_timestamp()),attempts=attempts+1,updated_at=now()
    where id=$1 returning *, $4::text payment_intent`,
    [r.id, accountId, randomUUID(), c.a.provider_object_id],
  );
}
export async function syncRefundRequest(db: DB, refundId: string) {
  // Both callers already serialize on the booking. Only verified inbox state
  // can settle the command; an HTTP create response never creates money entries.
  await db.query(
    `update private.refund_requests r set status=case when p.status='succeeded' then 'succeeded' when p.status in('failed','canceled') then 'failed' else 'submitted' end,
    claim_token=null,lease_until=null,error=null,updated_at=now()
    from private.provider_refunds p where r.provider_refund_id=$1 and p.provider_refund_id=r.provider_refund_id
    and r.attempt_id=p.attempt_id and r.amount=p.amount and r.status<>'succeeded'`,
    [refundId],
  );
}
async function requireLiveLease(db: DB, r: any) {
  ensure(
    (
      await one(db, "select clock_timestamp()<$1::timestamptz valid", [
        r.lease_until,
      ])
    )?.valid,
    409,
    "Refund worker lease expired before commit.",
  );
}
export async function completeRefund(r: any, result: RefundResult) {
  return transaction(async (db) => {
    await db.query("select id from public.bookings where id=$1 for update", [
      r.booking_id,
    ]);
    const current = await one(
      db,
      "select *,clock_timestamp() now from private.refund_requests where id=$1 for update",
      [r.id],
    );
    if (
      !current ||
      current.status !== "dispatching" ||
      current.claim_token !== r.claim_token ||
      current.lease_until <= current.now
    )
      return false;
    const intent =
      typeof result.payment_intent === "string"
        ? result.payment_intent
        : result.payment_intent?.id;
    if (
      !/^re_[A-Za-z0-9_]+$/.test(result.id) ||
      result.livemode === true ||
      result.amount !== r.amount ||
      result.currency !== r.currency ||
      intent !== r.payment_intent ||
      result.metadata?.pitchside_refund_request !== r.id ||
      ![
        "pending",
        "requires_action",
        "succeeded",
        "failed",
        "canceled",
      ].includes(result.status || "") ||
      ((r.provider_refund_id || r.candidate_refund_id) &&
        (r.provider_refund_id || r.candidate_refund_id) !== result.id)
    ) {
      await hold(db, current, "unexpected_provider_refund");
      await requireLiveLease(db, current);
      return false;
    }
    const other = await one(
      db,
      "select id from private.refund_requests where provider_refund_id=$1 and id<>$2",
      [result.id, r.id],
    );
    const receipt = await one(
      db,
      "select attempt_id,amount from private.provider_refunds where provider_refund_id=$1",
      [result.id],
    );
    if (
      other ||
      (receipt &&
        (receipt.attempt_id !== r.attempt_id || receipt.amount !== r.amount))
    ) {
      await hold(db, current, "refund_mapping_mismatch");
      await requireLiveLease(db, current);
      return false;
    }
    await db.query(
      "update private.refund_requests set status='submitted',provider_refund_id=$2,claim_token=null,lease_until=null,error=null,updated_at=now() where id=$1",
      [r.id, result.id],
    );
    await syncRefundRequest(db, result.id);
    await audit(db, null, "refund.submitted", r.id, {
      booking_id: r.booking_id,
      provider_refund_id: result.id,
    });
    await requireLiveLease(db, current);
    return true;
  });
}
export async function failRefund(r: any) {
  return transaction(async (db) => {
    await db.query("select id from public.bookings where id=$1 for update", [
      r.booking_id,
    ]);
    const current = await one(
      db,
      "select *,clock_timestamp() now from private.refund_requests where id=$1 for update",
      [r.id],
    );
    if (
      !current ||
      current.status !== "dispatching" ||
      current.claim_token !== r.claim_token ||
      current.lease_until <= current.now
    )
      return;
    await db.query(
      "update private.refund_requests set failures=failures+1 where id=$1",
      [r.id],
    );
    if (current.failures + 1 >= refundRequestPolicy.maxFailures) {
      await hold(db, current, "provider_response_uncertain");
      await requireLiveLease(db, current);
      return;
    }
    await db.query(
      "update private.refund_requests set status='queued',claim_token=null,lease_until=null,error='provider_response_uncertain',next_attempt_at=now()+($2*interval '1 second'),updated_at=now() where id=$1",
      [r.id, Math.min(3600, 15 * 2 ** current.failures)],
    );
    await requireLiveLease(db, current);
  });
}
export async function dispatchRefunds(provider?: RefundProvider) {
  if (!provider && !refundsConfigured()) return false;
  const client = provider || new StripeRefundProvider();
  const r = await transaction((db) => claimRefund(db, client.accountId));
  if (!r) return false;
  try {
    await client.verifyAccount();
    // Provider verification can take time. Recheck the lease and original
    // authorizer after it, before submitting a new instruction. This boundary
    // serializes with staff revocation; an already sent instruction still has
    // to be reconciled and must never be replaced automatically.
    const authorized = await transaction(async (db) => {
      await db.query("select id from public.bookings where id=$1 for update", [
        r.booking_id,
      ]);
      const current = await one(
        db,
        "select *,lease_until>clock_timestamp() leased from private.refund_requests where id=$1 for update",
        [r.id],
      );
      if (
        !current ||
        current.status !== "dispatching" ||
        current.claim_token !== r.claim_token ||
        !current.leased
      )
        return false;
      await db.query("select id from public.profiles where id=$1 for share", [
        current.authorized_by,
      ]);
      if (!(await currentAdmin(db, current.authorized_by))) {
        await hold(db, current, "requesting_admin_no_longer_authorized");
        return false;
      }
      return true;
    });
    if (!authorized) return false;
    const result =
      r.provider_refund_id || r.candidate_refund_id
        ? await client.retrieveRefund(
            r.provider_refund_id || r.candidate_refund_id,
          )
        : await client.createRefund({
            id: r.id,
            payment_intent: r.payment_intent,
            amount: r.amount,
          });
    return await completeRefund(r, result);
  } catch {
    await failRefund(r);
    return false;
  }
}
export async function retryRefund(
  u: User,
  id: string,
  reason: string,
  candidate?: string,
) {
  return transaction(async (db) => {
    const hint = await one(
      db,
      "select booking_id from private.refund_requests where id=$1",
      [id],
    );
    ensure(hint, 404, "Refund request not found.");
    await db.query("select id from public.bookings where id=$1 for update", [
      hint.booking_id,
    ]);
    const r = await one(
      db,
      "select *,clock_timestamp() now from private.refund_requests where id=$1 for update",
      [id],
    );
    await financeAuthority(db, u.id, u.auth_session_id);
    ensure(
      r.status === "held",
      409,
      "Only held refund requests can be retried.",
    );
    ensure(
      !candidate || /^re_[A-Za-z0-9_]+$/.test(candidate),
      400,
      "Invalid provider refund identifier.",
    );
    ensure(
      !candidate || !r.provider_refund_id || candidate === r.provider_refund_id,
      409,
      "A verified refund mapping cannot be replaced.",
    );
    ensure(
      candidate ||
        r.candidate_refund_id ||
        r.provider_refund_id ||
        !r.first_attempt_at ||
        r.now.getTime() - r.first_attempt_at.getTime() <
          refundRequestPolicy.retryHours * 3600000,
      409,
      "The safe create-retry window expired. Reconcile the original provider refund; do not create a new request.",
    );
    await db.query(
      "update private.refund_requests set status='queued',failures=0,revision=revision+1,error=null,next_attempt_at=now(),authorized_by=$2,candidate_refund_id=coalesce($3,candidate_refund_id),updated_at=now() where id=$1",
      [id, u.id, candidate || null],
    );
    await audit(
      db,
      u.id,
      candidate ? "refund.reconciliation_requested" : "refund.retry_requested",
      id,
      { reason, ...(candidate ? { candidate_refund_id: candidate } : {}) },
    );
    await emit(
      db,
      "refund.retry_requested",
      "booking",
      r.booking_id,
      u.id,
      await admins(db, "finance"),
      { refund_request_id: id, refund_revision: r.revision + 1 },
    );
    return { id, status: "queued" };
  });
}
export const refundRequestEvents = new Set([
  "refund.requested",
  "refund.request_held",
  "refund.retry_requested",
]);
export async function refundRequestContext(db: DB, e: any, uid: string) {
  const r = await one(
    db,
    "select r.*,b.payer_id from private.refund_requests r join public.bookings b on b.id=r.booking_id where r.id=$1",
    [e.metadata?.refund_request_id || null],
  );
  if (
    !r ||
    e.resource_type !== "booking" ||
    e.resource_id !== r.booking_id ||
    e.metadata?.refund_revision !== r.revision ||
    !e.recipient_ids.includes(uid)
  )
    return null;
  const admin = await currentAdmin(db, uid);
  if (!admin && (e.event_type !== "refund.requested" || uid !== r.payer_id))
    return null;
  if (
    e.event_type === "refund.request_held"
      ? r.status !== "held"
      : !["queued", "dispatching", "submitted"].includes(r.status)
  )
    return null;
  const amount = `€${(r.amount / 100).toFixed(2)}`;
  return {
    href: admin ? "/admin?tab=cases" : `/bookings/${r.booking_id}`,
    body:
      e.event_type === "refund.request_held"
        ? `Refund request for ${amount} needs administrator review. No new refund will be created automatically.`
        : e.event_type === "refund.retry_requested"
          ? `The same refund request for ${amount} was queued for a safe retry. Settlement is not yet confirmed.`
          : `A refund of ${amount} was requested. This is not confirmation that funds were returned. Cover and practitioner settlement remain under review.`,
  };
}
