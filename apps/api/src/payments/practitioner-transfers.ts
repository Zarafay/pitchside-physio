import {
  recordSubmitted,
  recordTransferReversal,
} from "./transfer-settlement.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { ensure, one, rows, pool, transaction, type DB } from "../db.ts";
import { currentFinance } from "../finance-access.ts";
import { admins, audit, emit } from "../events.ts";
import {
  StripeTransferProvider,
  transfersConfigured,
  verifyTransferSource,
  transferSnapshot,
  transferStateSnapshot,
  type TransferProvider,
} from "./transfer-provider.ts";
async function authority(db: DB, u: User) {
  await currentFinance(db, u,true);
  ensure(u.auth_session_id, 403, "Active administrator session required.");
  const s = await one(db, "select * from private.active_auth_session($1,$2)", [
    u.auth_session_id,
    u.id,
  ]);
  ensure(
    s?.aal === "aal2" && s.factor_status === "verified",
    403,
    "Administrator authenticator verification changed.",
  );
}
async function bookingLock(db: DB, id: string) {
  const b = await one(
    db,
    "select * from public.bookings where id=$1 for update",
    [id],
  );
  ensure(b, 404, "Booking not found.");
  return b;
}
async function eligible(db: DB, b: any, t?: any) {
  ensure(
    b.status === "completed" &&
      b.payment_status === "paid" &&
      b.payment_provider === "stripe_test" &&
      b.payout_status === "pending" &&
      b.ends_at <= new Date(),
    409,
    "Only completed captured bookings awaiting release are eligible.",
  );
  const a = await one(
    db,
    "select * from private.payment_attempts where booking_id=$1 and provider='stripe_test'",
    [b.id],
  );
  ensure(
    a?.status === "succeeded" &&
      a.provider_account_id &&
      a.provider_object_id &&
      a.amount === b.fee + b.platform_fee &&
      a.currency === "eur" &&
      b.currency === "EUR",
    409,
    "Verified original payment capture is required.",
  );
  const paid = await one(
    db,
    "select amount from public.payments where booking_id=$1 and kind='fixture' and status='paid' and provider='stripe_test' and idempotency_key=$2",
    [b.id, `stripe_test:${a.provider_object_id}:captured`],
  );
  ensure(
    paid?.amount === a.amount,
    409,
    "Capture journal does not match the booking.",
  );
  ensure(
    !(await one(
      db,
      `select 1 where exists(select 1 from public.cases where booking_id=$1 and status<>'resolved')
 or exists(select 1 from public.payments where booking_id=$1 and kind in('refund','payout'))
 or exists(select 1 from private.provider_refunds where attempt_id=$2 and status not in('failed','canceled'))
 or exists(select 1 from private.refund_requests where booking_id=$1 and status not in('failed'))
 or exists(select 1 from private.provider_disputes where attempt_id=$2)`,
      [b.id, a.id],
    )),
    409,
    "A case, refund or settlement record requires reconciliation before transfer.",
  );
  const p = await one(
    db,
    "select id from public.profiles where id=$1 and is_practitioner and account_state='active' and verification_status<>'suspended' for share",
    [b.practitioner_id],
  );
  ensure(p, 409, "Practitioner access changed.");
  const c = await one(
    db,
    "select * from private.connect_accounts where user_id=$1 for share",
    [b.practitioner_id],
  );
  ensure(
    c?.account_id &&
      c.platform_id === a.provider_account_id &&
      c.state === "ready" &&
      c.synced_generation === c.generation &&
      !c.sync_error &&
      c.checked_at &&
      Date.now() - c.checked_at.getTime() < 86400000,
    409,
    "A current ready payout account on the original payment platform is required.",
  );
  if (t)
    ensure(
      t.amount === b.fee &&
        t.captured_amount === a.amount &&
        t.attempt_id === a.id &&
        t.connect_id === c.id &&
        t.destination_id === c.account_id &&
        t.platform_id === a.provider_account_id &&
        t.payment_intent === a.provider_object_id,
      409,
      "Transfer authorization no longer matches current financial records.",
    );
  return { a, c };
}
const projection =
  "id,booking_id,amount,currency,status,revision,attempts,error,first_sent_at,created_at,submitted_at";
export async function authorizeTransfer(id: string, u: User, input: unknown) {
  const v = z
    .object({ request_id: z.uuid(), acknowledge: z.literal(true) })
    .strict()
    .parse(input);
  return transaction(async (db) => {
    const b = await bookingLock(db, id);
    await authority(db, u);
    const previous = await one(
      db,
      "select booking_id,authorized_by from private.practitioner_transfers where id=$1",
      [v.request_id],
    );
    ensure(
      !previous ||
        (previous.booking_id === id && previous.authorized_by === u.id),
      409,
      "Request identifier belongs to another transfer instruction.",
    );
    const old = await one(
      db,
      `select ${projection} from private.practitioner_transfers where booking_id=$1 and status<>'cancelled'`,
      [id],
    );
    if (old) return old;
    ensure(
      !previous,
      409,
      "This instruction was cancelled. Use a new request identifier.",
    );
    const { a, c } = await eligible(db, b);
    const t = await one(
      db,
      `insert into private.practitioner_transfers(id,booking_id,attempt_id,connect_id,authorized_by,platform_id,destination_id,payment_intent,amount,captured_amount,currency) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'eur') returning ${projection}`,
      [
        v.request_id,
        id,
        a.id,
        c.id,
        u.id,
        c.platform_id,
        c.account_id,
        a.provider_object_id,
        b.fee,
        a.amount,
      ],
    );
    await audit(db, u.id, "transfer.authorized", t.id, {
      booking_id: id,
      amount: b.fee,
    });
    return t;
  });
}
async function hold(db: DB, t: any, reason: string) {
  const current = await one(
    db,
    "update private.practitioner_transfers set status='held',revision=revision+1,claim_token=null,lease_until=null,error=$2 where id=$1 and status not in('held','submitted','cancelled') returning *",
    [t.id, reason],
  );
  if (!current) return;
  const b = await one(
    db,
    "select practitioner_id from public.bookings where id=$1",
    [t.booking_id],
  );
  await emit(
    db,
    "transfer.failed",
    "practitioner_transfer",
    t.id,
    null,
    [b.practitioner_id, ...(await admins(db, "finance"))],
    { revision: current.revision },
  );
  await audit(db, null, "transfer.held", t.id, { reason });
}
export async function claimTransfer(platformId: string, id?: string) {
  const hints = await rows(
    pool,
    `select id,booking_id from private.practitioner_transfers where platform_id=$1 and status in('queued','verifying','dispatching') and next_attempt_at<=clock_timestamp() and (lease_until is null or lease_until<=clock_timestamp()) and ($2::uuid is null or id=$2) order by next_attempt_at,id limit 10`,
    [platformId, id ?? null],
  );
  for (const hint of hints) {
    const result = await transaction(async (db) => {
      const b = await bookingLock(db, hint.booking_id);
      const t = await one(
        db,
        "select *,lease_until>clock_timestamp() leased,next_attempt_at<=clock_timestamp() due from private.practitioner_transfers where id=$1 for update",
        [hint.id],
      );
      if (
        !t ||
        !["queued", "verifying", "dispatching"].includes(t.status) ||
        t.leased ||
        !t.due
      )
        return null;
      if (
        t.attempts >= 6 ||
        (t.first_sent_at &&
          Date.now() - t.first_sent_at.getTime() >= 23 * 3600000)
      ) {
        await hold(db, t, "uncertain_submission_review");
        return null;
      }
      // Keep the original approving staff account authoritative before every dispatch.
      if (
        !(await one(
          db,
          "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'finance')",
          [t.authorized_by],
        ))
      ) {
        await hold(db, t, "authorizer_access_changed");
        return null;
      }
      try {
        await eligible(db, b, t);
      } catch (e: any) {
        if (e.status === 409) {
          await hold(db, t, "eligibility_changed");
          return null;
        }
        throw e;
      }
      return one(
        db,
        "update private.practitioner_transfers set status='verifying',claim_token=$2,lease_until=clock_timestamp()+interval '60 seconds',attempts=attempts+1 where id=$1 returning *",
        [t.id, randomUUID()],
      );
    });
    if (result) return result;
  }
  return null;
}
async function failure(claim: any, reason: string, definitive = false) {
  await transaction(async (db) => {
    await bookingLock(db, claim.booking_id);
    const t = await one(
      db,
      "select *,lease_until>clock_timestamp() leased from private.practitioner_transfers where id=$1 for update",
      [claim.id],
    );
    if (t.claim_token !== claim.claim_token || !t.leased) return;
    if (definitive || t.attempts >= 6) {
      await hold(db, t, reason);
      return;
    }
    await db.query(
      "update private.practitioner_transfers set status='queued',claim_token=null,lease_until=null,error=$2,next_attempt_at=clock_timestamp()+least(3600,30*power(2,attempts-1))*interval '1 second' where id=$1",
      [t.id, reason],
    );
  });
}
export async function dispatchTransfer(claim: any, p: TransferProvider) {
  let source: string;
  try {
    source = await verifyTransferSource(p, claim);
  } catch (e: any) {
    await failure(
      claim,
      e.status === 409 || e.name === "ZodError"
        ? "provider_evidence_mismatch"
        : "provider_unavailable",
      e.status === 409 || e.name === "ZodError",
    );
    return false;
  }
  const send = await transaction(async (db) => {
    const b = await bookingLock(db, claim.booking_id);
    const t = await one(
      db,
      "select *,lease_until>clock_timestamp() leased from private.practitioner_transfers where id=$1 for update",
      [claim.id],
    );
    if (
      t.claim_token !== claim.claim_token ||
      !t.leased ||
      t.status !== "verifying"
    )
      return null;
    const authorized = await one(
      db,
      "select id from public.profiles where id=$1 and private.has_staff_permission(id,'finance') for share",
      [t.authorized_by],
    );
    if (!authorized) {
      await hold(db, t, "authorizer_access_changed");
      return null;
    }
    try {
      await eligible(db, b, t);
    } catch (e: any) {
      if (e.status === 409) {
        await hold(db, t, "eligibility_changed");
        return null;
      }
      throw e;
    }
    if (
      t.first_sent_at &&
      Date.now() - t.first_sent_at.getTime() >= 23 * 3600000
    ) {
      await hold(db, t, "uncertain_submission_review");
      return null;
    }
    return one(
      db,
      "update private.practitioner_transfers set status='dispatching',source_charge=$2,first_sent_at=coalesce(first_sent_at,clock_timestamp()),lease_until=clock_timestamp()+interval '45 seconds' where id=$1 returning *",
      [t.id, source],
    );
  });
  if (!send) return false;
  let providerId: string;
  try {
    providerId = transferSnapshot(await p.createTransfer(send), send);
  } catch (e: any) {
    await failure(
      send,
      e.name === "ZodError" || e.status === 409
        ? "response_mismatch"
        : "uncertain_submission",
      e.name === "ZodError" || e.status === 409,
    );
    return false;
  }
  return transaction(async (db) => {
    await bookingLock(db, send.booking_id);
    const t = await one(
      db,
      "select *,lease_until>clock_timestamp() leased from private.practitioner_transfers where id=$1 for update",
      [send.id],
    );
    if (
      t.claim_token !== send.claim_token ||
      !t.leased ||
      t.status !== "dispatching"
    )
      return false;
    await recordSubmitted(db, t, providerId, null);
    return true;
  });
}
export async function dispatchTransfers(provider?: TransferProvider) {
  if (!provider && !transfersConfigured()) return 0;
  const p = provider ?? new StripeTransferProvider();
  // One instruction per cycle bounds provider calls and keeps other work independent.
  const t = await claimTransfer(p.platformId);
  if (!t) return 0;
  await dispatchTransfer(t, p);
  return 1;
}
export async function recoverTransfer(
  id: string,
  u: User,
  input: unknown,
  provider?: TransferProvider,
) {
  const v = z
    .discriminatedUnion("action", [
      z
        .object({
          action: z.literal("reconcile"),
          expected_revision: z.number().int().positive(),
          candidate_id: z
            .string()
            .regex(/^tr_[A-Za-z0-9_]+$/)
            .max(128),
        })
        .strict(),
      z
        .object({
          action: z.literal("cancel"),
          expected_revision: z.number().int().positive(),
        })
        .strict(),
    ])
    .parse(input);
  await authority(pool, u);
  const snapshot = await one(
    pool,
    "select *,lease_until>clock_timestamp() leased from private.practitioner_transfers where id=$1",
    [id],
  );
  ensure(snapshot, 404, "Transfer instruction not found.");
  if (v.action === "reconcile" && snapshot.status === "submitted") {
    ensure(
      snapshot.provider_transfer_id === v.candidate_id,
      409,
      "Transfer already bound to a different provider reference.",
    );
    return { status: "submitted" };
  }
  ensure(
    snapshot.revision === v.expected_revision && !snapshot.leased,
    409,
    "Instruction changed or is in progress. Refresh first.",
  );
  let verifiedReversal = 0;
  if (v.action === "reconcile") {
    ensure(
      snapshot.status === "held" &&
        snapshot.first_sent_at &&
        snapshot.source_charge,
      409,
      "Only an uncertain submitted attempt can be reconciled.",
    );
    const p = provider ?? new StripeTransferProvider();
    ensure(
      p.platformId === snapshot.platform_id,
      409,
      "Provider platform changed.",
    );
    await p.verifyPlatform();
    verifiedReversal = transferStateSnapshot(
      await p.retrieveTransfer(v.candidate_id),
      snapshot,
      v.candidate_id,
    ).amount_reversed;
  } else
    ensure(
      !snapshot.first_sent_at && ["queued", "held"].includes(snapshot.status),
      409,
      "A possibly submitted transfer cannot be cancelled locally. Reconcile it first.",
    );
  return transaction(async (db) => {
    await bookingLock(db, snapshot.booking_id);
    await authority(db, u);
    const t = await one(
      db,
      "select *,lease_until>clock_timestamp() leased from private.practitioner_transfers where id=$1 for update",
      [id],
    );
    if (v.action === "reconcile" && t.status === "submitted") {
      ensure(
        t.provider_transfer_id === v.candidate_id,
        409,
        "Transfer already bound to a different provider reference.",
      );
      await recordTransferReversal(db, t.id, verifiedReversal, { actor: u.id });
      return { status: t.status };
    }
    ensure(
      t.revision === v.expected_revision &&
        t.status === snapshot.status &&
        !t.leased &&
        t.first_sent_at?.getTime() === snapshot.first_sent_at?.getTime(),
      409,
      "Transfer instruction changed. Refresh first.",
    );
    if (v.action === "cancel") {
      ensure(
        !t.first_sent_at,
        409,
        "Transfer might already have been submitted.",
      );
      await db.query(
        "update private.practitioner_transfers set status='cancelled',revision=revision+1,error=null,claim_token=null,lease_until=null where id=$1",
        [id],
      );
      await audit(db, u.id, "transfer.cancelled_before_submission", id);
      return { status: "cancelled" };
    }
    await recordSubmitted(db, t, v.candidate_id, u.id);
    await recordTransferReversal(db, t.id, verifiedReversal, { actor: u.id });
    return { status: "submitted" };
  });
}
export const transferQueueSQL = `select b.id,j.title,p.full_name,b.fee,b.payout_status,b.status booking_status,t.id transfer_id,t.status,t.amount_reversed,t.revision,t.attempts,t.error,t.first_sent_at,t.created_at,t.submitted_at,t.lease_until,
 b.ends_at queue_time,concat(j.title,' ',p.full_name,' ',b.id,' ',t.id) search_text
 from public.bookings b join public.jobs j on j.id=b.job_id join public.profiles p on p.id=b.practitioner_id
 left join lateral(select * from private.practitioner_transfers x where x.booking_id=b.id order by x.created_at desc,x.id desc limit 1)t on true
 where b.payment_provider='stripe_test' and (b.status in('completed','disputed') or t.id is not null)`;
export function transferRoutes(app: Express) {
  app.post("/api/v1/admin/bookings/:id/transfer", async (req, res) => {
    const u = financeStaff(req),
      id = z.uuid().parse(req.params.id);
    res.json(
      await authorizeTransfer(
        id,
        { ...u, auth_session_id: req.authSessionId },
        req.body,
      ),
    );
  });
  app.post("/api/v1/admin/transfers/:id", async (req, res) => {
    const u = financeStaff(req),
      id = z.uuid().parse(req.params.id);
    res.json(
      await recoverTransfer(
        id,
        { ...u, auth_session_id: req.authSessionId },
        req.body,
      ),
    );
  });
}
