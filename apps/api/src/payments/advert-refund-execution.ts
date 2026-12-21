import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { financeStaff, type User } from "../auth.ts";
import { ensure, one, transaction, type DB } from "../db.ts";
import { currentFinance } from "../finance-access.ts";
import { getJob } from "../domain.ts";
import { admins, audit, emit } from "../events.ts";
import { consumeRateLimit, rateLimitKey } from "../rate-limit.ts";
import {
  StripeAdvertRefundProvider,
  type AdvertRefundProvider,
} from "./advert-refund-provider.ts";
const command = z
  .object({
    expected_revision: z.number().int().positive(),
    action: z.enum(["dispatch", "refresh"]),
  })
  .strict();
const terminal = new Set(["succeeded", "failed", "canceled"]);
const statuses = new Set(["pending", "requires_action", ...terminal]);
async function lock(db: DB, order: string, instruction: string) {
  const a = await one(
    db,
    "select job_id from private.advert_payment_orders where id=$1",
    [order],
  );
  ensure(a, 404, "Advert payment not found.");
  await getJob(db, a.job_id, true);
  await db.query(
    "select id from private.advert_payment_orders where id=$1 for update",
    [order],
  );
  const r = await one(
    db,
    "select * from private.advert_refund_instructions where id=$1 and order_id=$2 for update",
    [instruction, order],
  );
  ensure(r, 404, "Refund instruction not found.");
  return r;
}
async function authority(db: DB, u: User) {
  ensure(u.auth_session_id, 403, "Current finance session required.");
  await currentFinance(db, u, true);
}
const view = (e: any) => ({
  instruction_id: e.instruction_id,
  status: e.status,
  revision: e.revision,
  receipt_id: e.ledger_id,
  review_reason: e.hold_reason,
  provider_refund_id: e.provider_refund_id,
});
async function change(
  db: DB,
  id: string,
  status: string,
  reason: string | null,
  token?: string,
  ledger?: string,
) {
  return one(
    db,
    `update private.advert_refund_executions set revision=revision+case when (status,hold_reason) is distinct from($2::text,$3::text) then 1 else 0 end,status=$2,hold_reason=$3,ledger_id=coalesce($5::uuid,ledger_id),updated_at=clock_timestamp(),claim_token=case when $4::uuid is null or claim_token=$4 then null else claim_token end,lease_until=case when $4::uuid is null or claim_token=$4 then null else lease_until end where instruction_id=$1 returning *`,
    [id, status, reason, token || null, ledger || null],
  );
}
async function notify(db: DB, r: any, e: any, actor: string | null) {
  await emit(
    db,
    "advert.refund_updated",
    "advert_order",
    r.order_id,
    actor,
    [...new Set([r.payer_id, ...(await admins(db, "finance"))])],
    {
      refund_instruction_id: r.id,
      refund_revision: e.revision,
      refund_status: e.status,
      refund_execution: true,
    },
  );
}
const text = (v: unknown, pattern: RegExp) =>
  typeof v === "string" && v.length <= 255 && pattern.test(v) ? v : null;
const uuid = (v: unknown) =>
  z.uuid().safeParse(v).success ? (v as string) : null;
function project(value: unknown, r: any, e: any, platform: string) {
  const o: any = value && typeof value === "object" ? value : {};
  const p = {
    platform_id: platform,
    refund_id: text(o.id, /^re_[A-Za-z0-9_]+$/),
    intent_id: text(o.payment_intent, /^pi_[A-Za-z0-9_]+$/),
    amount:
      Number.isSafeInteger(o.amount) && o.amount > 0 && o.amount <= 2147483647
        ? o.amount
        : null,
    currency: text(o.currency, /^[a-z]{3}$/),
    provider_status: statuses.has(o.status) ? o.status : null,
    provider_created:
      Number.isSafeInteger(o.created) && o.created >= 0 ? o.created : null,
    metadata_instruction: uuid(o.metadata?.advert_refund_instruction_id),
    metadata_order: uuid(o.metadata?.advert_order_id),
  };
  const valid =
    o.object === "refund" &&
    o.livemode !== true &&
    p.platform_id === r.platform_id &&
    !!p.refund_id &&
    (!e.provider_refund_id || e.provider_refund_id === p.refund_id) &&
    p.intent_id === r.object_id &&
    p.amount === r.amount &&
    p.currency === r.currency &&
    p.metadata_instruction === r.id &&
    p.metadata_order === r.order_id &&
    !!p.provider_status &&
    p.provider_created !== null &&
    p.provider_created >= new Date(e.first_started_at).getTime() / 1000 - 300 &&
    p.provider_created <= Date.now() / 1000 + 300;
  return {
    ...p,
    valid,
    fingerprint: createHash("sha256")
      .update(JSON.stringify({ ...p, valid }))
      .digest("hex"),
  };
}
export async function applyAdvertRefundObservation(
  db: DB,
  order: string,
  instruction: string,
  source: { attempt_id?: string; event_id?: string },
  platformId: string,
  value: unknown,
) {
  const r = await lock(db, order, instruction);
  const e = await one(
    db,
    "select * from private.advert_refund_executions where instruction_id=$1 for update",
    [r.id],
  );
  const p = project(value, r, e, platformId);
  if (
    p.valid &&
    (await one(
      db,
      "select 1 from private.advert_refund_executions where platform_id=$1 and provider_refund_id=$2 and instruction_id<>$3",
      [r.platform_id, p.refund_id, r.id],
    ))
  )
    p.valid = false;
  await db.query(
    `insert into private.advert_refund_observations(instruction_id,attempt_id,event_id,fingerprint,platform_id,refund_id,intent_id,amount,currency,provider_status,provider_created,metadata_instruction,metadata_order,valid) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) on conflict(instruction_id,fingerprint) do nothing`,
    [
      r.id,
      source.attempt_id || null,
      source.event_id || null,
      p.fingerprint,
      p.platform_id,
      p.refund_id,
      p.intent_id,
      p.amount,
      p.currency,
      p.provider_status,
      p.provider_created,
      p.metadata_instruction,
      p.metadata_order,
      p.valid,
    ],
  );
  let status = e.status,
    reason = e.hold_reason,
    ledgerId: string | undefined;
  if (!p.valid) {
    status = "review";
    reason = "response_mismatch";
  } else {
    await db.query(
      "update private.advert_refund_executions set provider_refund_id=$2 where instruction_id=$1",
      [r.id, p.refund_id],
    );
    const conflict =
      e.hold_reason === "terminal_conflict" ||
      (terminal.has(e.status) &&
        terminal.has(p.provider_status) &&
        e.status !== p.provider_status) ||
      (e.ledger_id &&
        terminal.has(p.provider_status) &&
        p.provider_status !== "succeeded");
    // Stale pending observations cannot undo a recorded terminal outcome, and
    // contradictory terminal evidence stays held for explicit finance review.
    if (conflict) {
      status = "review";
      reason = "terminal_conflict";
    } else if (
      (!terminal.has(e.status) && !e.ledger_id) ||
      terminal.has(p.provider_status)
    ) {
      status = p.provider_status;
      reason = null;
    }
    if (p.provider_status === "succeeded") {
      const key = `pitchside:advert-refund-ledger:${r.id}`;
      const budget = await one(
        db,
        `select a.amount,
        (select coalesce(sum(p.amount),0)::int from public.payments p join private.advert_refund_instructions i on p.idempotency_key='pitchside:advert-refund-ledger:'||i.id::text where i.order_id=a.id and p.idempotency_key<>$2) spent
        from private.advert_payment_orders a where a.id=$1`,
        [r.order_id, key],
      );
      if (budget.spent + r.amount > budget.amount) {
        status = "review";
        reason = "response_mismatch";
      } else {
        await db.query(
          "insert into public.payments(job_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'refund',$3,'paid','stripe_test',$4) on conflict(idempotency_key) do nothing",
          [r.job_id, r.payer_id, r.amount, key],
        );
        const ledger = await one(
          db,
          "select id from public.payments where idempotency_key=$1",
          [key],
        );
        ledgerId = ledger.id;
      }
    }
  }
  // Ledger may be attached only in the same transaction as the terminal phase.
  const result = await change(
    db,
    r.id,
    status,
    reason,
    source.attempt_id,
    ledgerId,
  );
  if (result.revision !== e.revision) await notify(db, r, result, null);
  const observation = await one(
    db,
    "select id,valid from private.advert_refund_observations where instruction_id=$1 and fingerprint=$2",
    [r.id, p.fingerprint],
  );
  return {
    result: view(result),
    observation_id: observation.id,
    valid: observation.valid,
  };
}
async function observe(
  order: string,
  instruction: string,
  attempt: string,
  provider: AdvertRefundProvider,
  value: unknown,
) {
  const observed = await transaction((db) =>
    applyAdvertRefundObservation(
      db,
      order,
      instruction,
      { attempt_id: attempt },
      provider.accountId,
      value,
    ),
  );
  return observed.result;
}
/** A finance action dispatches one immutable instruction, or refreshes the
 * already bound object. Provider outcomes are recorded even after role loss. */
export async function executeAdvertRefund(
  u: User,
  order: string,
  instruction: string,
  input: unknown,
  provider: AdvertRefundProvider = new StripeAdvertRefundProvider(),
) {
  z.uuid().parse(order);
  z.uuid().parse(instruction);
  const v = command.parse(input);
  const claim = await transaction(async (db) => {
    const r = await lock(db, order, instruction);
    await authority(db, u);
    ensure(
      r.status === "queued" && r.revision === v.expected_revision,
      409,
      "Refund instruction changed. Refresh its current status.",
    );
    ensure(
      r.platform_id === provider.accountId,
      409,
      "Refund provider account mismatch.",
    );
    let e = await one(
      db,
      "select *,lease_until>clock_timestamp() leased,first_started_at<=clock_timestamp()-interval '23 hours' expired from private.advert_refund_executions where instruction_id=$1 for update",
      [r.id],
    );
    ensure(
      !e?.leased,
      409,
      "Refund processing is in progress. Retry this same instruction shortly.",
    );
    if (v.action === "dispatch" && e?.provider_refund_id)
      return { result: view(e) };
    ensure(
      v.action !== "refresh" || e?.provider_refund_id,
      409,
      "No provider refund is bound yet. Retry the original dispatch or request finance reconciliation.",
    );
    if (v.action === "dispatch" && e?.expired) {
      const held = await change(
        db,
        r.id,
        "review",
        "idempotency_window_expired",
      );
      if (held.revision !== e.revision) await notify(db, r, held, u.id);
      return { result: view(held) };
    }
    ensure(
      v.action !== "dispatch" || e?.status !== "review",
      409,
      "Refund evidence needs reconciliation before another dispatch attempt.",
    );
    const b = await consumeRateLimit(
      db,
      rateLimitKey(
        process.env.RATE_LIMIT_SECRET!,
        "advert-refund-execution:v1",
        u.id,
      ),
      10,
      60,
    );
    ensure(b.allowed, 429, "Too many refund actions. Try again in a minute.");
    if (v.action === "dispatch")
      ensure(
        !(
          await one(db, "select private.advert_refund_event_hold($1) held", [
            r.order_id,
          ])
        ).held,
        409,
        "Provider refund evidence needs reconciliation before dispatch.",
      );
    const token = randomUUID(),
      fresh = !e;
    if (!e)
      e = await one(
        db,
        "insert into private.advert_refund_executions(instruction_id,status,platform_id,claim_token,lease_until) values($1,'dispatching',$2,$3,clock_timestamp()+interval '90 seconds') returning *",
        [r.id, r.platform_id, token],
      );
    else
      e = await one(
        db,
        "update private.advert_refund_executions set claim_token=$2,lease_until=clock_timestamp()+interval '90 seconds',updated_at=clock_timestamp() where instruction_id=$1 returning *",
        [r.id, token],
      );
    await db.query(
      "insert into private.advert_refund_attempts(id,instruction_id,actor_id,auth_session_id,operation) values($1,$2,$3,$4,$5)",
      [
        token,
        r.id,
        u.id,
        u.auth_session_id,
        v.action === "dispatch" ? "create" : "retrieve",
      ],
    );
    await audit(db, u.id, "advert.refund_execution_requested", r.order_id, {
      instruction_id: r.id,
      attempt_id: token,
      action: v.action,
    });
    if (fresh) await notify(db, r, e, u.id);
    return { r, e, token };
  });
  if (claim.result) return claim.result;
  const { r, e, token } = claim;
  let value: unknown;
  try {
    await provider.verifyAccount();
    await transaction(async (db) => {
      await lock(db, order, instruction);
      const active = await one(
        db,
        "select *,lease_until>clock_timestamp() leased,first_started_at>clock_timestamp()-interval '23 hours' within_window from private.advert_refund_executions where instruction_id=$1 for update",
        [r.id],
      );
      await authority(db, u);
      ensure(
        active.claim_token === token && active.leased,
        409,
        "Refund execution claim changed.",
      );
      if (v.action === "dispatch")
        ensure(
          !(
            await one(db, "select private.advert_refund_event_hold($1) held", [
              r.order_id,
            ])
          ).held,
          409,
          "Provider refund evidence needs reconciliation before dispatch.",
        );
      ensure(
        v.action !== "dispatch" ||
          (!active.provider_refund_id && active.within_window),
        409,
        "The original refund must be reconciled before retrying.",
      );
    });
    value =
      v.action === "dispatch"
        ? await provider.createRefund(r)
        : await provider.retrieveRefund(e.provider_refund_id);
  } catch (error) {
    await transaction(async (db) => {
      const current = await lock(db, order, instruction);
      const live = await one(
        db,
        "select * from private.advert_refund_executions where instruction_id=$1 for update",
        [r.id],
      );
      if (live.claim_token !== token) return;
      const held = await change(
        db,
        r.id,
        live.provider_refund_id ? "review" : "uncertain",
        (error as any)?.status === 403
          ? "authority_changed"
          : "response_uncertain",
        token,
      );
      if (held.revision !== live.revision)
        await notify(db, current, held, null);
    });
    throw Object.assign(
      new Error(
        "Refund response is not confirmed. Keep this instruction and refresh its current status before retrying.",
      ),
      { status: (error as any)?.status === 403 ? 403 : 502 },
    );
  }
  const result = await observe(order, instruction, token, provider, value);
  await transaction((db) => authority(db, u));
  return result;
}
export function advertRefundExecutionRoutes(
  app: Express,
  provider?: () => AdvertRefundProvider,
) {
  app.post(
    "/api/v1/admin/advert-payments/:id/refund-instructions/:instruction/execute",
    async (req: any, res) => {
      const u = financeStaff(req);
      u.auth_session_id = req.authSessionId;
      res.setHeader("Cache-Control", "no-store");
      res.json(
        await executeAdvertRefund(
          u,
          req.params.id,
          req.params.instruction,
          req.body,
          provider?.(),
        ),
      );
    },
  );
}
