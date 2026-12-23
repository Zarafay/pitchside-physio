import { liveWorkspaceSession } from "../workspace-session.ts";
import { advertRefundRecoveryConfigured } from "./advert-refund-recovery.ts";
import { advertRefundReviewConfigured } from "./advert-refund-review.ts";
import { z } from "zod";
import type { Express } from "express";
import { user, financeStaff, type User } from "../auth.ts";
import { ensure, one, rows, transaction, type DB } from "../db.ts";
import { currentFinance } from "../finance-access.ts";
import { auditStaffRead } from "../staff-read-audit.ts";
import { readAdminPage } from "../admin-page.ts";
import { manages } from "../domain.ts";
import { advertRecoveryConfigured } from "./advert-recovery.ts";
import { advertCreationRecoveryConfigured } from "./advert-creation-recovery.ts";
import { advertReviewConfigured } from "./advert-review.ts";
import { advertRefundSummary } from "./advert-refund-instructions.ts";
import { advertRefundConfigured } from "./advert-refund-provider.ts";
import {
  advertOrderFilters,
  advertEventFilters,
} from "@pitchside/contracts/advert-payments";

const columns =
  "a.id,a.advert_title,a.target_cycle,a.amount,a.currency,a.duration_days,a.status,a.provider_status,a.created_at,a.captured_at,a.published_at";
async function rowsForResolutions(db: DB, id: string) {
  return rows(
    db,
    `select r.id,r.created_at,r.prior_reason,r.provider_status,r.outcome,r.reason,e.provider_event_id
    from private.advert_review_resolutions r join private.advert_provider_events e on e.id=r.event_id
    where r.order_id=$1 order by r.created_at desc,r.id limit 10`,
    [id],
  );
}
async function currentReader(db: DB, u: User) {
  ensure(u.auth_session_id, 403, "A current account session is required.");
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
    "Account access changed. Sign in again.",
  );
  const staff =
    p.is_admin ||
    !!(await one(
      db,
      "select 1 from private.staff_access where user_id=$1 and cardinality(permissions)>0",
      [u.id],
    ));
  ensure(
    !staff || (await liveWorkspaceSession(db, u.auth_session_id, u.id)),
    403,
    "Current workspace session required.",
  );
  return p;
}
async function financeRead<T>(
  u: User,
  scope: "finance_advert_orders" | "finance_advert_events",
  resource: string | null,
  fn: (db: DB) => Promise<T>,
) {
  const result = await transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read");
    await currentReader(db, u);
    await currentFinance(db, u, true);
    return fn(db);
  });
  await auditStaffRead(u, u.auth_session_id, scope, resource, "finance");
  return result;
}
export async function advertOrderPage(
  u: User,
  input: unknown,
  finance = false,
) {
  const read = (db: DB) =>
    readAdminPage(
      db,
      {
        sql: `select ${columns},${finance ? "a.payer_id,a.job_id,a.review_reason,a.platform_id,a.provider_object_id," : ""}a.created_at queue_time,concat(a.advert_title,' ',a.id,' ',a.job_id${finance ? ", ' ',a.provider_object_id,' ',a.payer_id" : ""}) search_text from private.advert_payment_orders a ${finance ? "" : "where a.payer_id=$3"}`,
        parameters: finance ? [] : [u.id],
        newest: true,
        filters: {
          review: "status='review_required'",
          paid: "captured_at is not null",
          unpaid: "captured_at is null",
          published: "published_at is not null",
        },
      },
      advertOrderFilters,
      ["advert-orders", finance ? "finance" : "payer", u.id],
      input,
    );
  if (finance) return financeRead(u, "finance_advert_orders", null, read);
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read");
    await currentReader(db, u);
    return read(db);
  });
}
export async function advertEventPage(u: User, input: unknown) {
  return financeRead(u, "finance_advert_events", null, (db) =>
    readAdminPage(
      db,
      {
        sql: `select e.id,e.provider_event_id,e.event_type,e.object_id,e.platform_id,e.status,e.attempts,e.error,e.received_at,e.processed_at,e.first_source,e.webhook_received_at,e.api_recovered_at,
      a.id advert_order_id,a.advert_title,e.received_at queue_time,rc.created_at reclassified_at,rc.source reclassification_source,
      concat(e.id,' ',e.provider_event_id,' ',e.object_id,' ',e.order_id,' ',coalesce(e.job_id,a.job_id),' ',a.advert_title) search_text
      from (
        select id,provider_event_id,event_type,object_id,platform_id,status,attempts,error,received_at,processed_at,first_source,webhook_received_at,api_recovered_at,order_id,job_id,null::text intent_id from private.advert_provider_events
        union all
        select id,provider_event_id,event_type,object_id,platform_id,status,attempts,error,received_at,processed_at,first_source,webhook_received_at,api_recovered_at,order_id,null::uuid job_id,intent_id from private.advert_refund_events
      ) e left join private.advert_refund_reclassifications rc on rc.event_id=e.id and e.event_type like 'refund.%'
      left join lateral (select o.id,o.job_id,o.advert_title from private.advert_payment_orders o
      where o.platform_id=e.platform_id and (o.provider_object_id=e.object_id or o.provider_object_id=e.intent_id or o.id=e.order_id) order by (o.provider_object_id=e.object_id or o.provider_object_id=e.intent_id) desc nulls last limit 1) a on true`,
        newest: true,
        filters: {
          review: "status='review'",
          pending: "status='pending'",
          processed: "status='processed'",
          ignored: "status='ignored'",
        },
      },
      advertEventFilters,
      ["advert-events", u.id],
      input,
    ),
  );
}
export async function advertOrderDetail(u: User, id: string) {
  const result = await transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read");
    const p = await currentReader(db, u);
    const a = await one(
      db,
      "select *,lease_until>clock_timestamp() leased from private.advert_payment_orders where id=$1",
      [id],
    );
    const own = a?.payer_id === u.id;
    const finance = !!(
      await one(
        db,
        "select private.has_staff_permission($1,'finance') allowed",
        [u.id],
      )
    )?.allowed;
    ensure(own || finance, 404, "Advert payment not found.");
    if (finance) await currentFinance(db, u, true);
    ensure(a, 404, "Advert payment not found.");
    const j = await one(db, "select * from public.jobs where id=$1", [
      a.job_id,
    ]);
    const visible = j && !j.removed_at && (await manages(db, p, j));
    const detail = await one(
      db,
      `select ${columns},a.policy_version,a.requested_application_deadline,a.paid_ledger_id receipt_id from private.advert_payment_orders a where a.id=$1`,
      [id],
    );
    return {
      ...detail,
      is_payer: own,
      finance,
      refunds: await advertRefundSummary(db, a, finance),
      advert_href: visible ? `/jobs/${j.id}` : null,
      ...(!finance
        ? {}
        : {
            payer_id: a.payer_id,
            job_id: a.job_id,
            review_reason: a.review_reason,
            provider_object_id: a.provider_object_id,
            platform_id: a.platform_id,
            review_version: a.review_version,
            review_resolution_available:
              advertReviewConfigured() &&
              a.status === "review_required" &&
              !!a.provider_object_id &&
              !a.captured_at &&
              !a.published_at &&
              !a.leased &&
              [
                "missing_binding",
                "processing_failed",
                "event_order_ambiguous",
                "idempotency_window_expired",
              ].includes(a.review_reason),
            review_resolutions: await rowsForResolutions(db, id),
            refund_recovery_available: advertRefundRecoveryConfigured(),
            refund_review_available: advertRefundReviewConfigured(),
            recovery_available:
              !!a.provider_object_id && advertRecoveryConfigured(),
            creation_recovery_available:
              !a.provider_object_id &&
              !!a.create_started_at &&
              !a.captured_at &&
              !a.published_at &&
              ["creating", "pending", "review_required"].includes(a.status) &&
              !(
                await one(
                  db,
                  "select lease_until>clock_timestamp() leased from private.advert_payment_orders where id=$1",
                  [id],
                )
              )?.leased &&
              advertCreationRecoveryConfigured(),
            creation_reconciliation:
              (await one(
                db,
                "select id,provider_event_id,provider_request_id,created_at,reason from private.advert_creation_reconciliations where order_id=$1",
                [id],
              )) ?? null,
          }),
    };
  });
  if (result.finance)
    await auditStaffRead(
      u,
      u.auth_session_id,
      "finance_advert_orders",
      id,
      "finance",
    );
  return result;
}
export async function advertOrderHistory(u: User, id: string, input: unknown) {
  // Detail check supplies the same original-payer vs fresh finance decision.
  const detail = await advertOrderDetail(u, id);
  const result = await transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read");
    await currentReader(db, u);
    if (detail.finance) await currentFinance(db, u, true);
    return readAdminPage(
      db,
      {
        sql: `select e.id,e.event_type,e.status,e.received_at,e.processed_at,${detail.finance ? "e.provider_event_id,e.error,e.attempts,e.first_source,e.webhook_received_at,e.api_recovered_at," : ""}e.received_at queue_time,e.event_type search_text
        from private.advert_provider_events e join private.advert_payment_orders a on a.id=$3
        where ${detail.finance ? "(e.order_id=a.id or e.object_id=a.provider_object_id)" : "a.payer_id=$4 and e.order_id=a.id and e.job_id=a.job_id and e.platform_id=a.platform_id and e.object_id=a.provider_object_id and (e.status='processed' or (e.status='review' and e.error='late_capture'))"}`,
        parameters: detail.finance ? [id] : [id, u.id],
        newest: true,
      },
      [["all", "All updates"]],
      ["advert-order-history", id, u.id, detail.finance ? "finance" : "payer"],
      input,
    );
  });
  if (detail.finance)
    await auditStaffRead(
      u,
      u.auth_session_id,
      "finance_advert_events",
      id,
      "finance",
    );
  return result;
}
export async function advertRefundHistory(u: User, id: string, input: unknown) {
  const detail = await advertOrderDetail(u, id);
  const result = await transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read");
    await currentReader(db, u);
    if (detail.finance) await currentFinance(db, u, true);
    return readAdminPage(
      db,
      {
        sql: `select r.id,r.amount,r.currency,coalesce(x.status,r.status) status,r.status instruction_status,r.revision,x.revision execution_revision,r.created_at,coalesce(x.updated_at,r.updated_at) updated_at,x.ledger_id receipt_id,${
          detail.finance
            ? `r.reason,r.cancel_reason,x.hold_reason,x.provider_refund_id,
          (r.status='queued' and x.instruction_id is null) can_cancel,
          (${advertRefundConfigured() ? "true" : "false"} and r.status='queued' and x.provider_refund_id is null and coalesce(x.status<>'review',true)
            and coalesce(x.lease_until<=clock_timestamp(),true) and coalesce(x.first_started_at>clock_timestamp()-interval '23 hours',true)
            and not private.advert_refund_event_hold(r.order_id)) can_dispatch,
          (${advertRefundConfigured() ? "true" : "false"} and r.status='queued' and x.provider_refund_id is not null and coalesce(x.lease_until<=clock_timestamp(),true)) can_refresh,
          (x.status='review' or exists(select 1 from private.advert_refund_events e where e.platform_id=r.platform_id and (e.instruction_id=r.id or e.object_id=x.provider_refund_id) and e.status='review')) review_needed,
          (select jsonb_build_object('id',rv.id,'created_at',rv.created_at,'outcome',rv.outcome,'reason',rv.reason) from private.advert_refund_review_resolutions rv where rv.instruction_id=r.id order by rv.created_at desc,rv.id desc limit 1) last_review,`
            : ""
        }r.created_at queue_time,r.id::text search_text
        from private.advert_refund_instructions r join private.advert_payment_orders a on a.id=r.order_id left join private.advert_refund_executions x on x.instruction_id=r.id
        where r.order_id=$3 ${detail.finance ? "" : "and a.payer_id=$4"}`,
        parameters: detail.finance ? [id] : [id, u.id],
        newest: true,
      },
      [["all", "All refund instructions"]],
      ["advert-refund-history", id, u.id, detail.finance ? "finance" : "payer"],
      input,
    );
  });
  if (detail.finance)
    await auditStaffRead(
      u,
      u.auth_session_id,
      "finance_advert_orders",
      id,
      "finance",
    );
  return result;
}
export function advertHistoryRoutes(app: Express) {
  const actor = (req: any) => ({
    ...user(req),
    auth_session_id: req.authSessionId,
  });
  app.get("/api/v1/advert-payments", async (req, res) =>
    res.json(await advertOrderPage(actor(req), req.query)),
  );
  app.get("/api/v1/advert-payments/:id", async (req, res) =>
    res.json(
      await advertOrderDetail(actor(req), z.uuid().parse(req.params.id)),
    ),
  );
  app.get("/api/v1/advert-payments/:id/history", async (req, res) =>
    res.json(
      await advertOrderHistory(
        actor(req),
        z.uuid().parse(req.params.id),
        req.query,
      ),
    ),
  );
  app.get("/api/v1/advert-payments/:id/refund-history", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(
      await advertRefundHistory(
        actor(req),
        z.uuid().parse(req.params.id),
        req.query,
      ),
    );
  });
  app.get("/api/v1/admin/advert-payments", async (req, res) =>
    res.json(await advertOrderPage(financeStaff(req), req.query, true)),
  );
  app.get("/api/v1/admin/advert-events", async (req, res) =>
    res.json(await advertEventPage(financeStaff(req), req.query)),
  );
}
