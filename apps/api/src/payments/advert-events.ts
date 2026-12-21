import { pool, one, rows, transaction, ensure, type DB } from "../db.ts";
import { getJob, jobManagers, manages, matching } from "../domain.ts";
import { admins, emit, audit } from "../events.ts";
import { advertCanRenew } from "../advert-lifecycle.ts";
import { advertEventStatuses } from "./advert-webhook.ts";

async function finish(db: DB, e: any, status = "processed") {
  await db.query(
    "update private.advert_provider_events set status=$2,error=null,processed_at=clock_timestamp() where id=$1",
    [e.id, status],
  );
}
async function review(db: DB, e: any, a: any, reason: string) {
  await db.query(
    "update private.advert_provider_events set status='review',error=$2,processed_at=clock_timestamp() where id=$1",
    [e.id, reason],
  );
  // A later contradictory event must never undo a captured/published receipt.
  if (a && !a.published_at)
    await db.query(
      "update private.advert_payment_orders set status='review_required',review_reason=$2,claim_token=null,lease_until=null,updated_at=clock_timestamp() where id=$1",
      [a.id, reason],
    );
  await emit(
    db,
    "finance.reconciliation_mismatch",
    "advert_provider_event",
    e.id,
    null,
    await admins(db, "finance"),
    {
      advert_order_id: a?.id || null,
      provider_event_id: e.provider_event_id,
      reason,
    },
  );
}
async function defer(db: DB, e: any, a: any) {
  if (e.attempts >= 5) return review(db, e, a, "missing_binding");
  await db.query(
    "update private.advert_provider_events set attempts=attempts+1,error='missing_binding',next_attempt_at=clock_timestamp()+($2*interval '1 second') where id=$1",
    [e.id, 15 * 2 ** e.attempts],
  );
}

// Call only with locked immutable event/order/job rows. Finance reconciliation
// additionally verifies current provider evidence before reaching this boundary.
export async function settleAdvertEvent(db: DB, e: any, a: any, j: any) {
  const p = e.payload;
  if (
    a.platform_id !== e.platform_id ||
    a.job_id !== e.job_id ||
    a.id !== e.order_id ||
    a.provider_object_id !== e.object_id ||
    p.amount !== a.amount ||
    p.currency !== a.currency ||
    p.status !== advertEventStatuses[e.event_type] ||
    (e.event_type === "payment_intent.succeeded" &&
      p.amount_received !== a.amount)
  ) {
    return review(db, e, a, "event_mismatch");
  }
  if (e.event_type === "payment_intent.succeeded") {
    if (a.captured_at) return finish(db, e, "ignored");
    const now = (await one(db, "select clock_timestamp() now")).now;
    const payer = await one(
      db,
      "select * from public.profiles where id=$1 for share",
      [a.payer_id],
    );
    const eligible =
      a.status !== "review_required" &&
      a.status !== "cancelled" &&
      j.cover_type !== "fixture" &&
      !j.removed_at &&
      +new Date(j.ends_at) > +now &&
      j.version === a.job_version &&
      j.advert_cycle === a.target_cycle - 1 &&
      (a.target_cycle === 1
        ? j.status === "awaiting_payment"
        : advertCanRenew(j, now)) &&
      (!a.requested_application_deadline ||
        (+new Date(a.requested_application_deadline) > +now &&
          +new Date(a.requested_application_deadline) <=
            +new Date(j.ends_at))) &&
      payer?.account_state === "active" &&
      payer.verification_status !== "suspended" &&
      (await manages(db, payer, j)) &&
      !(await one(
        db,
        "select 1 from public.payments where job_id=$1 and kind='advert' and status='paid' and idempotency_key=any($2::text[])",
        [
          j.id,
          [
            `advert:${j.id}:cycle:${a.target_cycle}`,
            ...(a.target_cycle === 1 ? [`advert:${j.id}`] : []),
          ],
        ],
      ));
    const key = `stripe_test:advert:${a.platform_id}:${a.provider_object_id}:captured`;
    await db.query(
      "insert into public.payments(job_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'advert',$3,'paid','stripe_test',$4) on conflict(idempotency_key) do nothing",
      [j.id, a.payer_id, a.amount, key],
    );
    const ledger = await one(
      db,
      "select * from public.payments where idempotency_key=$1",
      [key],
    );
    ensure(
      ledger.job_id === j.id &&
        ledger.payer_id === a.payer_id &&
        ledger.kind === "advert" &&
        ledger.amount === a.amount &&
        ledger.status === "paid" &&
        ledger.provider === "stripe_test" &&
        !ledger.booking_id,
      409,
      "Advert journal identity conflict.",
    );
    await db.query(
      "update private.advert_payment_orders set captured_at=$2,paid_ledger_id=$3,status='paid',provider_status='succeeded',last_event_created=$4,last_event_id=$5,last_event_type=$6,notice_revision=notice_revision+1,claim_token=null,lease_until=null,updated_at=$2 where id=$1",
      [
        a.id,
        now,
        ledger.id,
        e.event_created,
        e.provider_event_id,
        e.event_type,
      ],
    );
    if (eligible) {
      const updated = await one(
        db,
        `update public.jobs set status='open',advert_cycle=$2,version=version+1,requested_application_deadline=$3,
        advert_expires_at=$4::timestamptz+($5*interval '1 day'),application_deadline=least($3::timestamptz,$4::timestamptz+($5*interval '1 day'),ends_at) where id=$1 returning *`,
        [
          j.id,
          a.target_cycle,
          a.requested_application_deadline,
          now,
          a.duration_days,
        ],
      );
      await db.query(
        "update private.advert_payment_orders set status='published',published_at=$2,review_reason=null where id=$1",
        [a.id, now],
      );
      const metadata = {
        advert_cycle: a.target_cycle,
        policy_version: a.policy_version,
        advert_order_id: a.id,
      };
      const type = a.target_cycle === 1 ? "advert.published" : "advert.renewed";
      await emit(
        db,
        a.target_cycle === 1 ? "advert.published" : "advert.renewed",
        "job",
        j.id,
        a.payer_id,
        await jobManagers(db, j),
        metadata,
      );
      await emit(
        db,
        "advert.match_found",
        "job",
        j.id,
        a.payer_id,
        await matching(db, updated),
        metadata,
      );
      await audit(db, a.payer_id, type, j.id, {
        ...metadata,
        simulated: false,
        provider: "stripe_test",
        amount: a.amount,
      });
      await finish(db, e);
    } else await review(db, e, a, "late_capture");
    await emit(
      db,
      "advert.payment_succeeded",
      "advert_order",
      a.id,
      null,
      [a.payer_id],
      {
        ledger_id: ledger.id,
        advert_cycle: a.target_cycle,
        published: !!eligible,
      },
    );
    return;
  }
  if (
    a.captured_at ||
    a.status === "cancelled" ||
    a.status === "review_required" ||
    (a.last_event_created !== null &&
      Number(e.event_created) < Number(a.last_event_created))
  )
    return finish(db, e, "ignored");
  // Stripe timestamps have second precision. Conflicting nonterminal states in
  // the same second cannot safely be ordered by arrival or event ID.
  if (
    a.last_event_created !== null &&
    Number(e.event_created) === Number(a.last_event_created)
  ) {
    if (a.last_event_type !== e.event_type)
      return review(db, e, a, "event_order_ambiguous");
    return finish(db, e, "ignored");
  }
  const updated = await one(
    db,
    "update private.advert_payment_orders set status=$2,provider_status=$3,last_event_created=$4,last_event_id=$5,last_event_type=$6,notice_revision=notice_revision+1,claim_token=null,lease_until=null,updated_at=clock_timestamp() where id=$1 returning *",
    [
      a.id,
      p.status === "canceled" ? "cancelled" : "pending",
      p.status,
      e.event_created,
      e.provider_event_id,
      e.event_type,
    ],
  );
  if (
    ["payment_intent.payment_failed", "payment_intent.canceled"].includes(
      e.event_type,
    )
  )
    await emit(
      db,
      "advert.payment_failed",
      "advert_order",
      a.id,
      null,
      [a.payer_id],
      {
        notice_revision: updated.notice_revision,
        cancelled: p.status === "canceled",
      },
    );
  await finish(db, e);
}

export async function processAdvertEvent(id: string) {
  return transaction(async (db) => {
    const e = await one(
      db,
      "select * from private.advert_provider_events where id=$1 and status='pending' and next_attempt_at<=clock_timestamp() for update skip locked",
      [id],
    );
    if (!e) return;
    // Lookup without locking first, then use the same organisation -> job ->
    // order lock order as checkout preparation. Metadata alone cannot bind a PI.
    const found = await one(
      db,
      "select * from private.advert_payment_orders where id=$1 or provider_object_id=$2 order by (provider_object_id=$2) desc nulls last limit 1",
      [e.order_id, e.object_id],
    );
    if (!found) return defer(db, e, null);
    const j = await getJob(db, found.job_id, true);
    const a = await one(
      db,
      "select * from private.advert_payment_orders where id=$1 for update",
      [found.id],
    );
    if (!a.provider_object_id) return defer(db, e, a);
    await settleAdvertEvent(db, e, a, j);
  });
}
export async function processAdvertEvents(limit = 25) {
  const batch = await rows<{ id: string }>(
    pool,
    "select id from private.advert_provider_events where status='pending' and next_attempt_at<=clock_timestamp() order by received_at,id limit $1",
    [limit],
  );
  for (const e of batch) {
    try {
      await processAdvertEvent(e.id);
    } catch {
      await transaction(async (db) => {
        const current = await one(
          db,
          "select * from private.advert_provider_events where id=$1 and status='pending' for update",
          [e.id],
        );
        if (!current) return;
        if (current.attempts >= 5)
          await review(db, current, null, "processing_failed");
        else
          await db.query(
            "update private.advert_provider_events set attempts=attempts+1,error='processing_failed',next_attempt_at=clock_timestamp()+($2*interval '1 second') where id=$1",
            [e.id, 15 * 2 ** current.attempts],
          );
      });
    }
  }
}
