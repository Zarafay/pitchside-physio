import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { ensure, one, rows, transaction, type DB } from "../db.ts";
import { currentFinance } from "../finance-access.ts";
import { getJob } from "../domain.ts";
import { admins, audit, emit } from "../events.ts";
import { consumeRateLimit, rateLimitKey } from "../rate-limit.ts";

import { advertRefundConfigured } from "./advert-refund-provider.ts";

const reason = z.string().trim().min(10).max(500);
const requestSchema = z
  .object({
    request_id: z.uuid(),
    amount: z.number().int().positive().max(2147483647),
    expected_remaining: z.number().int().positive().max(2147483647),
    reason,
  })
  .strict();
const cancelSchema = z
  .object({
    command_id: z.uuid(),
    expected_revision: z.number().int().positive(),
    reason,
  })
  .strict();

async function authority(db: DB, u: User) {
  ensure(u.auth_session_id, 403, "A current finance session is required.");
  await currentFinance(db, u, true);
}
async function lockOrder(db: DB, id: string) {
  const hint = await one(
    db,
    "select job_id from private.advert_payment_orders where id=$1",
    [id],
  );
  ensure(hint, 404, "Advert payment not found.");
  await getJob(db, hint.job_id, true);
  return one(
    db,
    "select * from private.advert_payment_orders where id=$1 for update",
    [id],
  );
}
async function budget(db: DB, u: User) {
  const r = await consumeRateLimit(
    db,
    rateLimitKey(
      process.env.RATE_LIMIT_SECRET!,
      "advert-refund-instruction:v1",
      u.id,
    ),
    10,
    60,
  );
  ensure(r.allowed, 429, "Too many refund decisions. Try again in a minute.");
}
export async function advertRefundSummary(db: DB, a: any, finance: boolean) {
  const ledger =
    a.paid_ledger_id &&
    (await one(db, "select * from public.payments where id=$1", [
      a.paid_ledger_id,
    ]));
  const verified = !!(
    a.captured_at &&
    a.provider_object_id &&
    ledger?.job_id === a.job_id &&
    ledger.payer_id === a.payer_id &&
    ledger.amount === a.amount &&
    ledger.kind === "advert" &&
    ledger.provider === "stripe_test" &&
    ledger.status === "paid" &&
    !ledger.booking_id
  );
  const totals = await one(
    db,
    `select coalesce(sum(r.amount) filter(where r.status='queued' and x.ledger_id is null and (x.status is null or x.status not in('failed','canceled'))),0)::int reserved,
 coalesce(sum(r.amount) filter(where x.ledger_id is not null),0)::int refunded,count(*)::int count from private.advert_refund_instructions r left join private.advert_refund_executions x on x.instruction_id=r.id where r.order_id=$1`,
    [a.id],
  );
  const evidenceHold = (
    await one(db, "select private.advert_refund_event_hold($1) held", [a.id])
  ).held;
  const payerActive =
    (
      await one(db, "select account_state from public.profiles where id=$1", [
        a.payer_id,
      ])
    )?.account_state === "active";
  const remaining = verified
    ? Math.max(0, a.amount - totals.reserved - totals.refunded)
    : 0;
  const items = await rows(
    db,
    `select r.id,r.amount,r.currency,coalesce(x.status,r.status) status,r.status instruction_status,r.revision,x.revision execution_revision,r.created_at,coalesce(x.updated_at,r.updated_at) updated_at,x.ledger_id receipt_id${finance ? ",r.reason,r.cancel_reason,r.actor_id,r.cancelled_by,x.provider_refund_id,x.hold_reason" : ""} from private.advert_refund_instructions r left join private.advert_refund_executions x on x.instruction_id=r.id where r.order_id=$1 order by r.created_at desc,r.id desc limit 10`,
    [a.id],
  );
  return {
    currency: a.currency,
    reserved_amount: totals.reserved,
    refundable_amount: remaining,
    refunded_amount: totals.refunded,
    instruction_count: totals.count,
    recent_instructions: items,
    has_more: totals.count > items.length,
    dispatch_enabled: advertRefundConfigured(),
    dispatch_unavailable_reason: advertRefundConfigured()
      ? null
      : "Refund provider dispatch is not enabled. Recording an instruction reserves the amount for review; it does not return funds.",
    ...(finance
      ? {
          evidence_hold: evidenceHold,
          can_request:
            verified && payerActive && !evidenceHold && remaining > 0,
          unavailable_reason: !verified
            ? "A verified original capture is required."
            : evidenceHold
              ? "Provider refund evidence needs finance reconciliation."
              : !payerActive
                ? "Payer account closure has started. A retained-record finance review is required."
                : remaining === 0
                  ? "The captured amount is already refunded or reserved by refund instructions."
                  : null,
        }
      : {}),
  };
}
const response = (r: any) => ({
  id: r.id,
  order_id: r.order_id,
  status: r.status,
  revision: r.revision,
  message:
    r.status === "cancelled"
      ? "The unsent refund instruction was cancelled. No refund was sent."
      : "Refund instruction recorded. Recording an instruction does not return funds; check its execution status.",
});
async function notify(db: DB, a: any, r: any, actor: string) {
  await emit(
    db,
    "advert.refund_updated",
    "advert_order",
    a.id,
    actor,
    [...new Set([a.payer_id, ...(await admins(db, "finance"))])],
    {
      refund_instruction_id: r.id,
      refund_revision: r.revision,
      refund_status: r.status,
    },
  );
}
export async function requestAdvertRefund(u: User, id: string, input: unknown) {
  z.uuid().parse(id);
  const v = requestSchema.parse(input);
  return transaction(async (db) => {
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended('advert_refund_request:'||$1,0))",
      [v.request_id],
    );
    const payer = await one(
      db,
      "select payer_id from private.advert_payment_orders where id=$1",
      [id],
    );
    ensure(payer, 404, "Advert payment not found.");
    await db.query(
      "select pg_advisory_xact_lock_shared(hashtextextended('advert-payer:'||$1,0))",
      [payer.payer_id],
    );
    const a = await lockOrder(db, id);
    await authority(db, u);
    const prior = await one(
      db,
      "select * from private.advert_refund_instructions where id=$1",
      [v.request_id],
    );
    if (prior) {
      ensure(
        prior.order_id === id &&
          prior.actor_id === u.id &&
          prior.amount === v.amount &&
          prior.expected_remaining === v.expected_remaining &&
          prior.reason === v.reason,
        409,
        "This request identifier belongs to a different refund instruction.",
      );
      return response(prior);
    }
    ensure(
      (
        await one(
          db,
          "select account_state from public.profiles where id=$1 for share",
          [a.payer_id],
        )
      )?.account_state === "active",
      409,
      "Payer account closure has started. This payment needs a retained-record finance review before a new refund instruction.",
    );
    const summary = await advertRefundSummary(db, a, true);
    ensure(
      summary.can_request,
      409,
      summary.unavailable_reason || "Refund instruction unavailable.",
    );
    ensure(
      v.expected_remaining === summary.refundable_amount &&
        v.amount <= summary.refundable_amount,
      409,
      "Refundable amount changed. Refresh before recording a refund.",
    );
    await budget(db, u);
    const r = await one(
      db,
      `insert into private.advert_refund_instructions(id,order_id,job_id,payer_id,capture_ledger_id,platform_id,object_id,amount,currency,expected_remaining,reason,actor_id,auth_session_id)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`,
      [
        v.request_id,
        id,
        a.job_id,
        a.payer_id,
        a.paid_ledger_id,
        a.platform_id,
        a.provider_object_id,
        v.amount,
        a.currency,
        v.expected_remaining,
        v.reason,
        u.id,
        u.auth_session_id,
      ],
    );
    await audit(db, u.id, "advert.refund_instruction_recorded", id, {
      instruction_id: r.id,
      amount: r.amount,
      reason: r.reason,
    });
    await notify(db, a, r, u.id);
    return response(r);
  });
}
export async function cancelAdvertRefund(
  u: User,
  id: string,
  instruction: string,
  input: unknown,
) {
  z.uuid().parse(id);
  z.uuid().parse(instruction);
  const v = cancelSchema.parse(input);
  return transaction(async (db) => {
    await db.query(
      "select pg_advisory_xact_lock(hashtextextended('advert_refund_cancel:'||$1,0))",
      [v.command_id],
    );
    const a = await lockOrder(db, id);
    const r = await one(
      db,
      "select * from private.advert_refund_instructions where id=$1 and order_id=$2 for update",
      [instruction, id],
    );
    await authority(db, u);
    ensure(r, 404, "Refund instruction not found.");
    const prior = await one(
      db,
      "select * from private.advert_refund_instructions where cancel_command_id=$1",
      [v.command_id],
    );
    if (prior) {
      ensure(
        prior.id === instruction &&
          prior.order_id === id &&
          prior.cancelled_by === u.id &&
          prior.cancel_reason === v.reason &&
          prior.revision === v.expected_revision + 1,
        409,
        "This cancellation command belongs to another decision.",
      );
      return response(prior);
    }
    ensure(
      r.status === "queued" &&
        r.revision === v.expected_revision &&
        !(await one(
          db,
          "select 1 from private.advert_refund_executions where instruction_id=$1",
          [r.id],
        )),
      409,
      "Refund instruction changed. Refresh before cancelling.",
    );
    await budget(db, u);
    const cancelled = await one(
      db,
      "update private.advert_refund_instructions set status='cancelled',revision=revision+1,cancel_command_id=$2,cancelled_by=$3,cancel_session_id=$4,cancel_reason=$5,updated_at=clock_timestamp() where id=$1 returning *",
      [instruction, v.command_id, u.id, u.auth_session_id, v.reason],
    );
    await audit(db, u.id, "advert.refund_instruction_cancelled", id, {
      instruction_id: instruction,
      command_id: v.command_id,
      reason: v.reason,
    });
    await notify(db, a, cancelled, u.id);
    return response(cancelled);
  });
}
export function advertRefundInstructionRoutes(app: Express) {
  app.post(
    "/api/v1/admin/advert-payments/:id/refund-instructions",
    async (req: any, res) => {
      const u = financeStaff(req);
      u.auth_session_id = req.authSessionId;
      res.setHeader("Cache-Control", "no-store");
      res.json(await requestAdvertRefund(u, req.params.id, req.body));
    },
  );
  app.post(
    "/api/v1/admin/advert-payments/:id/refund-instructions/:instruction/cancel",
    async (req: any, res) => {
      const u = financeStaff(req);
      u.auth_session_id = req.authSessionId;
      res.setHeader("Cache-Control", "no-store");
      res.json(
        await cancelAdvertRefund(
          u,
          req.params.id,
          req.params.instruction,
          req.body,
        ),
      );
    },
  );
}
