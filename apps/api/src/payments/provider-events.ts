import {
  applyTransferEvent,
  transferProviderEvents,
} from "./transfer-events.ts";
import { holdCancellationForCapture } from "./payment-cancellations.ts";
import { syncRefundRequest } from "./refund-requests.ts";
import { disputeEvent } from "./provider-disputes.ts";
import { one, rows, transaction, type DB } from "../db.ts";
import type { User } from "../auth.ts";
import { eligible, getJob, parties } from "../domain.ts";
import { admins, emit } from "../events.ts";
import { confirmPaidBooking } from "../payment-confirmation.ts";

async function review(db: DB, e: any, a: any, reason: string) {
  await db.query(
    "update private.provider_events set status='review',error=$2,processed_at=now() where id=$1",
    [e.id, reason],
  );
  if (a) {
    await db.query(
      "update private.payment_attempts set status='review_required',review_reason=$2,updated_at=now() where id=$1",
      [a.id, reason],
    );
    await db.query(
      "update public.bookings set payout_status=case when payout_status in ('released','paid') then payout_status else 'paused' end where id=$1",
      [a.booking_id],
    );
  }
  await emit(
    db,
    "finance.reconciliation_mismatch",
    "operations",
    a?.id || null,
    null,
    await admins(db, "finance"),
    { provider_event_id: e.id, reason },
  );
}
async function deferred(db: DB, e: any, reason: string) {
  if (e.attempts >= 5) {
    await review(db, e, null, reason);
    return;
  }
  await db.query(
    "update private.provider_events set attempts=attempts+1,error=$2,next_attempt_at=now()+($3*interval '1 second') where id=$1",
    [e.id, reason, Math.min(3600, 15 * 2 ** e.attempts)],
  );
}
async function paymentEvent(db: DB, e: any, a: any, b: any) {
  const p = e.payload;
  if (
    p.amount !== a.amount ||
    p.currency !== a.currency ||
    (e.event_type === "payment_intent.succeeded" &&
      (p.amount_received !== a.amount || p.status !== "succeeded"))
  ) {
    await review(db, e, a, "amount_currency_or_status_mismatch");
    return;
  }
  if (e.event_type === "payment_intent.succeeded") {
    const recorded = await one(
      db,
      "insert into public.payments(booking_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'fixture',$3,'paid','stripe_test',$4) on conflict(idempotency_key) do nothing returning id",
      [
        b.id,
        b.payer_id,
        a.amount,
        `stripe_test:${a.provider_object_id}:captured`,
      ],
    );
    if (!recorded) return; // Different event IDs can describe the same capture.
    await holdCancellationForCapture(db, a.id);
    const j = await getJob(db, b.job_id, true);
    const practitioner = await one<User>(
      db,
      "select * from public.profiles where id=$1 for update",
      [b.practitioner_id],
    );
    const canConfirm =
      b.payment_provider === "stripe_test" &&
      a.status !== "review_required" &&
      b.status === "awaiting_payment" &&
      new Date(b.reserved_until) > new Date() &&
      new Date(b.starts_at) > new Date() &&
      j.status === "reserved" &&
      practitioner &&
      (await eligible(db, practitioner, j));
    if (canConfirm) {
      await confirmPaidBooking(db, b, j, b.payer_id);
      await db.query(
        "update private.payment_attempts set status='succeeded',review_reason=null,last_event_at=greatest(last_event_at,$2),updated_at=now() where id=$1",
        [a.id, e.event_created],
      );
    } else {
      await db.query(
        "update private.payment_attempts set status='review_required',review_reason='success_after_reservation_or_eligibility_changed',last_event_at=greatest(last_event_at,$2),updated_at=now() where id=$1",
        [a.id, e.event_created],
      );
      // Keep identity locked. Never resurrect an expired slot or displace a new booking.
      await db.query(
        "update public.bookings set payment_status='review_required',payout_status='paused' where id=$1",
        [b.id],
      );
      await emit(db, "payment.late_success_review", "booking", b.id, null, [
        b.payer_id,
        ...(await admins(db, "finance")),
      ]);
    }
    return;
  }
  // Terminal captures cannot be undone by an older/repeated failure callback.
  if (
    await one(db, "select 1 from public.payments where idempotency_key=$1", [
      `stripe_test:${a.provider_object_id}:captured`,
    ])
  )
    return;
  if (
    a.status === "review_required" ||
    Number(e.event_created) < Number(a.last_event_at)
  )
    return;
  const mapping: Record<string, [string, string, string]> = {
    "payment_intent.payment_failed": ["failed", "failed", "payment.failed"],
    "payment_intent.processing": [
      "processing",
      "processing",
      "payment.processing",
    ],
    "payment_intent.requires_action": [
      "requires_action",
      "pending",
      "payment.action_required",
    ],
    "payment_intent.canceled": ["canceled", "failed", "payment.failed"],
  };
  const next = mapping[e.event_type];
  if (!next || a.status === next[0] || a.status === "canceled") return;
  await db.query(
    "update private.payment_attempts set status=$2,last_event_at=$3,updated_at=now() where id=$1",
    [a.id, next[0], e.event_created],
  );
  if (b.status === "awaiting_payment")
    await db.query("update public.bookings set payment_status=$2 where id=$1", [
      b.id,
      next[1],
    ]);
  await emit(db, next[2], "booking", b.id, null, [b.payer_id]);
}
async function refundEvent(db: DB, e: any, a: any, b: any) {
  const p = e.payload;
  if (
    !Number.isSafeInteger(p.amount) ||
    p.amount <= 0 ||
    p.amount > a.amount ||
    p.currency !== a.currency ||
    !["pending", "requires_action", "succeeded", "failed", "canceled"].includes(
      p.status,
    )
  ) {
    await review(db, e, a, "invalid_refund");
    return;
  }
  if (
    !(await one(db, "select 1 from public.payments where idempotency_key=$1", [
      `stripe_test:${a.provider_object_id}:captured`,
    ]))
  ) {
    await deferred(db, e, "refund_before_capture");
    return;
  }
  const old = await one(
    db,
    "select * from private.provider_refunds where provider_refund_id=$1 for update",
    [p.id],
  );
  if (old && (old.amount !== p.amount || old.attempt_id !== a.id)) {
    await review(db, e, a, "refund_mapping_mismatch");
    return;
  }
  if (
    old?.status === "succeeded" ||
    (old && Number(e.event_created) < Number(old.last_event_at))
  )
    return;
  const total = await one(
    db,
    "select coalesce(sum(amount),0)::int as amount from public.payments where booking_id=$1 and provider='stripe_test' and kind='refund'",
    [b.id],
  );
  if (p.status === "succeeded" && total.amount + p.amount > a.amount) {
    await review(db, e, a, "refund_exceeds_capture");
    return;
  }
  await db.query(
    "insert into private.provider_refunds(provider_refund_id,attempt_id,amount,status,last_event_at) values($1,$2,$3,$4,$5) on conflict(provider_refund_id) do update set status=excluded.status,last_event_at=excluded.last_event_at",
    [p.id, a.id, p.amount, p.status, e.event_created],
  );
  await syncRefundRequest(db, p.id);
  if (p.status === "succeeded") {
    const entry = await one(
      db,
      "insert into public.payments(booking_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'refund',$3,'paid','stripe_test',$4) on conflict do nothing returning id",
      [b.id, b.payer_id, p.amount, `stripe_test:${p.id}:refunded`],
    );
    if (!entry) return;
    const state =
      total.amount + p.amount === a.amount ? "refunded" : "partially_refunded";
    await db.query(
      "update public.bookings set payment_status=$2,payout_status=case when payout_status in ('released','paid') then payout_status else 'paused' end,status=case when status in ('confirmed','awaiting_completion','completed') then 'disputed' else status end where id=$1",
      [b.id, state],
    );
    await db.query(
      "insert into public.cases(booking_id,category,description,source) select $1,'refund_review','Provider refund recorded. Review cover and practitioner settlement before resolving.','provider' where not exists(select 1 from public.cases where booking_id=$1 and status<>'resolved')",
      [b.id],
    );
    // A refund is not authority to cancel cover or settle a practitioner award.
    await emit(db, "refund.succeeded", "booking", b.id, null, [
      b.payer_id,
      ...(await admins(db, "finance")),
    ]);
  } else if (old?.status !== p.status) {
    await emit(
      db,
      ["failed", "canceled"].includes(p.status)
        ? "refund.failed"
        : "refund.processing",
      "booking",
      b.id,
      null,
      [b.payer_id, ...(await admins(db, "finance"))],
    );
  }
}

export async function processProviderEvents() {
  let count = 0;
  for (let i = 0; i < 40; i++) {
    const worked = await transaction(async (db) => {
      const e = await one(
        db,
        "select * from private.provider_events where status='pending' and next_attempt_at<=now() order by received_at for update skip locked limit 1",
      );
      if (!e) return false;
      await db.query("savepoint provider_event");
      try {
        if (transferProviderEvents.has(e.event_type)) {
          const outcome = await applyTransferEvent(db, e);
          if (outcome?.defer) await deferred(db, e, outcome.defer);
          else if (outcome?.review) await review(db, e, null, outcome.review);
          else
            await db.query(
              "update private.provider_events set status='processed',processed_at=now(),error=null,attempts=attempts+1 where id=$1",
              [e.id],
            );
          await db.query("release savepoint provider_event");
          return true;
        }
        const hint = await one(
          db,
          "select booking_id from private.payment_attempts where provider_object_id=$1",
          [e.payment_intent_id],
        );
        if (!hint) {
          await deferred(db, e, "payment_mapping_not_available");
          return true;
        }
        const b = await one(
          db,
          "select * from public.bookings where id=$1 for update",
          [hint.booking_id],
        );
        const a = await one(
          db,
          "select * from private.payment_attempts where provider_object_id=$1 for update",
          [e.payment_intent_id],
        );
        if (!a) {
          await deferred(db, e, "payment_mapping_not_available");
          return true;
        }
        if (!b || b.payment_provider !== "stripe_test") {
          await review(db, e, a, "booking_provider_mismatch");
          return true;
        }
        if (e.event_type.startsWith("payment_intent."))
          await paymentEvent(db, e, a, b);
        else if (e.event_type.startsWith("charge.dispute.")) {
          if (
            !(await one(
              db,
              "select 1 from public.payments where idempotency_key=$1",
              [`stripe_test:${a.provider_object_id}:captured`],
            ))
          ) {
            // A signed dispute may beat the capture webhook. Freeze preparation
            // now so a later capture cannot automatically fulfil this reservation.
            await db.query(
              "update private.payment_attempts set status='review_required',review_reason='dispute_before_capture',updated_at=now() where id=$1",
              [a.id],
            );
            await db.query(
              "update public.bookings set payout_status=case when payout_status in('released','paid') then payout_status else 'paused' end where id=$1",
              [b.id],
            );
            await deferred(db, e, "dispute_before_capture");
            return true;
          }
          const reason = await disputeEvent(db, e, a, b);
          if (reason) {
            await review(db, e, a, reason);
            return true;
          }
        } else await refundEvent(db, e, a, b);
        await db.query(
          "update private.provider_events set status='processed',processed_at=now(),error=null,attempts=attempts+1 where id=$1 and status='pending' and next_attempt_at<=now()",
          [e.id],
        );
        await db.query("release savepoint provider_event");
      } catch (error: any) {
        await db.query("rollback to savepoint provider_event");
        await db.query("release savepoint provider_event");
        await deferred(
          db,
          e,
          /^[0-9A-Z]{5}$/.test(error.code || "")
            ? `processing_failed:${error.code}`
            : "processing_failed",
        );
      }
      return true;
    });
    if (!worked) break;
    count++;
  }
  return count;
}
