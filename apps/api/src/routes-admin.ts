import {
  changeAccountStatus,
  requireCurrentAdministrator,
} from "./account-status.ts";
import { adminContentTrustRoutes } from "./admin-content-trust.ts";
import { financeWorkspaceRoutes } from "./finance-workspace.ts";
import { financeQueues, financeAuthority } from "./finance-access.ts";
import { recordCaseDecision } from "./case-decisions.ts";
import {
  cancellationStatus,
  retryCancellation,
} from "./payments/payment-cancellations.ts";
import {
  refundRequests,
  requestRefund,
  retryRefund,
} from "./payments/refund-requests.ts";
import { readProviderBalances } from "./payments/provider-balances.ts";
import { recoveryStatus, retryRecovery } from "./payments/provider-recovery.ts";
import {
  adminQueueName,
  readAdminQueue,
  adminQueueCounts,
} from "./admin-queues.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { documentState } from "./document-quarantine.ts";
import { credentialProjection } from "./credential-notifications.ts";
import type { Express } from "express";
import { z } from "zod";
import { auditStaffRead } from "./staff-read-audit.ts";
import { verificationActor } from "./verification-access.ts";
import { admin, verificationStaff, financeStaff } from "./auth.ts";
import { pool, one, rows, transaction, ensure } from "./db.ts";
import { emit, audit, admins } from "./events.ts";
import { adminManagementRoutes } from "./routes-admin-management.ts";
import { reconcileLocalEmail } from "./email-reconciliation.ts";
import { uuid, releaseMessage, parties } from "./domain.ts";
import {
  refreshVerification,
  notifyEligibilityRisk,
} from "./eligibility-review.ts";
export function adminRoutes(app: Express) {
  adminManagementRoutes(app);
  adminContentTrustRoutes(app);
  financeWorkspaceRoutes(app);
  app.get(
    "/api/v1/admin/bookings/:id/payment-cancellation",
    async (req, res) => {
      const u = financeStaff(req),
        id = uuid.parse(req.params.id);
      const result = await cancellationStatus(id);
      await auditStaffRead(
        u,
        req.authSessionId,
        "finance_cancellation",
        id,
        "finance",
      );
      res.json(result);
    },
  );
  app.post(
    "/api/v1/admin/payment-cancellations/:id/retry",
    async (req, res) => {
      const u = financeStaff(req),
        v = z
          .object({
            revision: z.number().int().positive(),
            reason: z.string().trim().min(10).max(2000),
            provider_intent_id: z
              .string()
              .regex(/^pi_[A-Za-z0-9_]+$/)
              .max(200)
              .optional(),
          })
          .strict()
          .parse(req.body);
      res.json(
        await retryCancellation(
          u,
          uuid.parse(req.params.id),
          v.revision,
          v.reason,
          v.provider_intent_id,
        ),
      );
    },
  );
  app.get("/api/v1/admin/bookings/:id/refund-requests", async (req, res) => {
    const u = financeStaff(req);
    const query = z
      .object({ before: uuid.optional() })
      .strict()
      .parse(req.query);
    const id = uuid.parse(req.params.id),
      result = await refundRequests(id, query.before);
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_refunds",
      id,
      "finance",
    );
    res.json(result);
  });
  app.post("/api/v1/admin/bookings/:id/refund-requests", async (req, res) => {
    const u = financeStaff(req);
    const v = z
      .object({
        request_id: uuid,
        amount: z.number().int().positive().max(10000000),
        expected_remaining: z.number().int().nonnegative().max(10000000),
        reason: z.string().trim().min(10).max(2000),
      })
      .strict()
      .parse(req.body);
    res.json(await requestRefund(u, uuid.parse(req.params.id), v));
  });
  app.post("/api/v1/admin/refund-requests/:id/retry", async (req, res) => {
    const u = financeStaff(req);
    const v = z
      .object({
        reason: z.string().trim().min(10).max(2000),
        provider_refund_id: z
          .string()
          .regex(/^re_[A-Za-z0-9_]+$/)
          .max(200)
          .optional(),
      })
      .strict()
      .parse(req.body);
    res.json(
      await retryRefund(
        u,
        uuid.parse(req.params.id),
        v.reason,
        v.provider_refund_id,
      ),
    );
  });

  app.get("/api/v1/admin/provider-recovery", async (req, res) => {
    const u = financeStaff(req),
      result = await recoveryStatus();
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_recovery",
      null,
      "finance",
    );
    res.json(result);
  });
  app.post("/api/v1/admin/provider-recovery/:id/retry", async (req, res) => {
    const u = financeStaff(req),
      id = uuid.parse(req.params.id);
    const { reason } = z
      .object({ reason: z.string().trim().min(10).max(1000) })
      .strict()
      .parse(req.body);
    await transaction((db) =>
      retryRecovery(db, id, u.id, reason, req.authSessionId),
    );
    res.json({ queued: true });
  });
  app.get("/api/v1/admin/cases/:id/provider-balances", async (req, res) => {
    const u = financeStaff(req);
    const id = uuid.parse(req.params.id);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      return readProviderBalances(db, id, req.query);
    });
    ensure(result, 404, "Provider dispute not found.");
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_balances",
      id,
      "finance",
    );
    res.json(result);
  });
  app.get("/api/v1/admin/credentials", async (req, res) => {
    const u = verificationStaff(req);
    const v = z
      .object({
        filter: z
          .enum([
            "all",
            "pending",
            "expiring",
            "expired",
            "failed",
            "rejected",
            "needs_information",
          ])
          .default("pending"),
        account: z.uuid().optional(),
        q: z.string().trim().max(160).default(""),
        page: z.coerce.number().int().min(1).max(10000).default(1),
      })
      .strict()
      .parse(req.query);
    const search = `%${v.q.replace(/[\\%_]/g, "\\$&")}%`;
    const where = `($5::uuid is null or user_id=$5) and ($1='' or concat(full_name,' ',label,' ',profession) ilike $2)
      and ($3='all' or ($3='pending' and status='pending')
        or ($3='expiring' and status='approved' and days_remaining between 0 and $4 and scan_cleared and not has_replacement)
        or ($3='expired' and (status='expired' or (status='approved' and days_remaining<0)) and not has_replacement)
        or ($3='needs_information' and status='needs_information') or ($3='failed' and scan_status in ('failed','blocked')) or ($3='rejected' and status='rejected'))`;
    const params = [
      v.q,
      search,
      v.filter,
      Math.max(...policy.credentialReminderDays),
      v.account ?? null,
    ];
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const source = `with review as (${credentialProjection()})`;
      return {
        items: await rows(
          db,
          `${source} select * from review where ${where} order by case when $3 in ('expiring','expired') then expires_at end asc nulls last,created_at desc,id desc limit 25 offset $6`,
          [...params, (v.page - 1) * 25],
        ),
        total: (await one(
          db,
          `${source} select count(*)::int n from review where ${where}`,
          params,
        ))!.n,
        page: v.page,
        page_size: 25,
      };
    });
    result.items = result.items.map((c) => ({
      ...c,
      can_review: c.user_id !== u.id,
    }));
    await auditStaffRead(
      u,
      req.authSessionId,
      "verification_queue",
      v.account ?? null,
      "verification",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  // The local-only legacy user endpoint now leads to the complete paged directory.
  app.get("/api/v1/admin/users", async (req, res) => {
    admin(req);
    res.redirect(
      307,
      "/api/v1/admin/directory" +
        (req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : ""),
    );
  });
  app.post("/api/v1/admin/users/:id/status", async (req, res) => {
    const u = admin(req),
      v = z
        .object({
          suspended: z.boolean(),
          reason: z.string().min(10).max(2000),
        })
        .parse(req.body),
      id = uuid.parse(req.params.id);
    ensure(id !== u.id, 400, "You cannot suspend your own account.");
    await transaction(async (db) => {
      const locked = await rows(
        db,
        "select * from public.profiles where id=any($1::uuid[]) order by id for update",
        [[u.id, id]],
      );
      await requireCurrentAdministrator(db, u.id, req.authSessionId);
      const p = locked.find((p) => p.id === id);
      ensure(
        p && !p.is_admin,
        403,
        "Use a separate access review for administrator accounts.",
      );
      ensure(
        p.account_state === "active",
        409,
        "A closing or closed account cannot be restored.",
      );
      await changeAccountStatus(db, p, u.id, v.suspended, v.reason);
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/admin/bookings/:id/payout", async (req, res) => {
    const u = financeStaff(req);
    ensure(
      req.body.simulate === true,
      400,
      "Acknowledge local payout simulation.",
    );
    await transaction(async (db) => {
      const b = await one(
        db,
        "select * from public.bookings where id=$1 for update",
        [uuid.parse(req.params.id)],
      );
      ensure(
        b && b.status === "completed" && b.payment_status === "paid",
        409,
        "Only completed paid bookings are eligible.",
      );
      ensure(
        b.payment_provider === "local_simulator",
        409,
        "Provider payouts require the provider settlement workflow.",
      );
      if (b.payout_status === "paid") return;
      ensure(
        b.payout_status === "pending",
        409,
        "This payout cannot be released.",
      );
      ensure(
        !(await one(
          db,
          "select 1 from public.cases where booking_id=$1 and status<>'resolved'",
          [b.id],
        )),
        409,
        "Resolve the open case first.",
      );
      await financeAuthority(db, u.id, req.authSessionId);
      await db.query(
        "insert into public.payments(booking_id,payer_id,kind,amount,status,idempotency_key) values($1,$2,'payout',$3,'paid',$4) on conflict do nothing",
        [b.id, b.practitioner_id, b.fee, `payout:${b.id}`],
      );
      await db.query(
        "update public.bookings set payout_status='paid' where id=$1",
        [b.id],
      );
      await emit(db, "payout.paid", "booking", b.id, u.id, [b.practitioner_id]);
      await audit(db, u.id, "local_payout.paid", b.id);
    });
    res.json({ ok: true, simulated: true });
  });
  app.get("/api/v1/admin", async (req, res) => {
    const u = admin(req);
    const queues = await adminQueueCounts(pool);
    await auditStaffRead(
      u,
      req.authSessionId,
      "admin_queue_counts",
      null,
      "admin",
    );
    res.json({ queues });
  });
  app.get("/api/v1/admin/queues/:queue", async (req, res) => {
    const financial = financeQueues.has(String(req.params.queue));
    const u = financial ? financeStaff(req) : admin(req);
    const queue = adminQueueName(req.params.queue);
    const result = await readAdminQueue(queue, req.query);
    await auditStaffRead(
      u,
      req.authSessionId,
      financial ? "finance_queue" : `admin_queue.${queue}`,
      null,
      financial ? "finance" : "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.post("/api/v1/admin/credentials/:id", async (req, res) => {
    const u = verificationStaff(req),
      v = z
        .object({
          status: z.enum(["approved", "rejected"]),
          version: z.number().int().positive().optional(),
          note: z.string().min(3).max(2000),
        })
        .parse(req.body);
    await transaction(async (db) => {
      const c = await one(
        db,
        "select * from public.credentials where id=$1 for update",
        [uuid.parse(req.params.id)],
      );
      ensure(c, 404, "Credential not found.");
      await verificationActor(db, u.id, c.user_id, req.authSessionId);
      const information = await one(
        db,
        "select * from private.credential_information where credential_id=$1 and closed_at is null",
        [c.id],
      );
      const hasHistory =
        information ||
        (await one(
          db,
          "select 1 from private.credential_information where credential_id=$1 limit 1",
          [c.id],
        ));
      ensure(
        (!hasHistory && v.version === undefined) ||
          v.version === c.review_version,
        409,
        "This review changed. Refresh before deciding.",
      );
      ensure(
        v.status !== "approved" || !information || information.responded_at,
        409,
        "Read the practitioner's response before approving, or reject with a reason.",
      );

      ensure(
        v.status !== "approved" ||
          ["clean", "not_required"].includes(await documentState(db, c)),
        409,
        "The document safety check must pass before approval.",
      );
      if (c.status === v.status) return;
      ensure(
        v.status !== "approved" ||
          !c.expires_at ||
          (
            await one(
              db,
              "select $1::date >= (now() at time zone 'Europe/Dublin')::date as valid",
              [c.expires_at],
            )
          )?.valid,
        400,
        "Expired documents cannot be approved.",
      );
      await db.query(
        "update public.credentials set status=$2,review_note=$3,reviewed_by=$4,reviewed_at=now() where id=$1",
        [c.id, v.status, v.note, u.id],
      );
      if (information)
        await db.query(
          "update private.credential_information set closed_at=now(),outcome=$2,decision_note=$3 where id=$1",
          [information.id, v.status, v.note],
        );
      await refreshVerification(db, c.user_id, u.id);
      await notifyEligibilityRisk(db, c.user_id, u.id);
      await emit(
        db,
        v.status === "approved"
          ? "verification.approved"
          : "verification.rejected",
        "credential",
        c.id,
        u.id,
        [
          c.user_id,
          ...(v.status === "rejected"
            ? (await admins(db, "verification")).filter((id) => id !== u.id)
            : []),
        ],
      );
      await audit(db, u.id, `credential.${v.status}`, c.id, { note: v.note });
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/admin/credentials/:id/rescan", async (req, res) => {
    const u = verificationStaff(req);
    const { reason } = z
      .object({ reason: z.string().trim().min(10).max(500) })
      .strict()
      .parse(req.body);
    await transaction(async (db) => {
      const c = await one(
        db,
        "select * from public.credentials where id=$1 for update",
        [uuid.parse(req.params.id)],
      );
      ensure(c, 404, "Credential not found.");
      await verificationActor(db, u.id, c.user_id, req.authSessionId);
      const scan = await one(
        db,
        "select * from private.document_scans where credential_id=$1 for update",
        [c.id],
      );
      ensure(
        scan && scan.status === "failed",
        409,
        "Only a failed safety check can be retried. Blocked files need a new upload.",
      );
      await db.query(
        "update private.document_scans set status='queued',attempts=0,next_attempt_at=now(),claim_token=null,lease_expires_at=null,error_code=null,completed_at=null where credential_id=$1",
        [c.id],
      );
      await audit(db, u.id, "document.scan_retry_requested", c.id, { reason });
      await emit(
        db,
        "document.scan_retry_requested",
        "credential",
        c.id,
        u.id,
        [c.user_id, ...(await admins(db, "verification"))],
      );
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/admin/messages/:id", async (req, res) => {
    const u = admin(req),
      v = z.object({ approve: z.boolean() }).parse(req.body);
    await transaction(async (db) => {
      const hint = await one(
        db,
        "select conversation_id from public.messages where id=$1",
        [uuid.parse(req.params.id)],
      );
      ensure(hint, 409, "This message has already been reviewed.");
      await one(
        db,
        "select id from public.conversations where id=$1 for update",
        [hint.conversation_id],
      );
      ensure(
        await one(
          db,
          "select 1 from public.profiles where id=$1 and is_admin and account_state='active' and verification_status<>'suspended' for share",
          [u.id],
        ),
        403,
        "Administrator access changed.",
      );
      const m = await one(
        db,
        "select * from public.messages where id=$1 and status='pending' for update",
        [uuid.parse(req.params.id)],
      );
      ensure(m, 409, "This message has already been reviewed.");
      if (v.approve) await releaseMessage(db, m, u.id);
      else {
        await db.query(
          "update public.messages set status='rejected' where id=$1",
          [m.id],
        );
        await emit(
          db,
          "message.moderation_rejected",
          "conversation",
          m.conversation_id,
          u.id,
          [m.author_id],
        );
      }
      await audit(
        db,
        u.id,
        v.approve ? "message.approved" : "message.rejected",
        m.id,
      );
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/admin/cases/:id", async (req, res) => {
    const u = admin(req),
      v = z
        .object({
          action: z.enum(["cancel_refund", "resume"]),
          resolution: z.string().min(10).max(3000),
          review_version: z.number().int().positive().optional(),
        })
        .parse(req.body);
    await transaction(async (db) => {
      const hint = await one(
        db,
        "select booking_id from public.cases where id=$1",
        [uuid.parse(req.params.id)],
      );
      ensure(hint, 404, "Case not found.");
      const b = await one(
        db,
        "select * from public.bookings where id=$1 for update",
        [hint.booking_id],
      );
      const c = await one(
        db,
        "select * from public.cases where id=$1 for update",
        [req.params.id],
      );
      ensure(
        await one(
          db,
          "select 1 from public.profiles where id=$1 and is_admin and account_state='active' and verification_status<>'suspended' for share",
          [u.id],
        ),
        403,
        "Administrator access changed.",
      );
      ensure(c && c.status !== "resolved", 409, "Case is already resolved.");
      const evidence = await one(
        db,
        "select 1 from private.case_evidence_requests where case_id=$1 union all select 1 from private.case_files where case_id=$1 limit 1",
        [c.id],
      );
      ensure(
        !evidence || v.review_version === c.review_version,
        409,
        "The case evidence changed. Refresh and review it before deciding.",
      );
      ensure(
        !(await one(
          db,
          "select 1 from private.case_evidence_requests where case_id=$1 and status='awaiting'",
          [c.id],
        )),
        409,
        "Review responses or withdraw outstanding information requests before resolving this case.",
      );
      ensure(
        !(await one(
          db,
          "select 1 from private.case_files where case_id=$1 and status in('uploading','queued','scanning')",
          [c.id],
        )),
        409,
        "Wait for supporting-file uploads and safety checks before deciding.",
      );
      ensure(b && b.status === "disputed", 409, "Booking is not under review.");
      ensure(
        b.payment_provider === "local_simulator",
        409,
        "Provider-funded cases require verified refund and settlement reconciliation; simulation is blocked.",
      );
      if (v.action === "cancel_refund") {
        await db.query(
          "update public.bookings set status='cancelled',payment_status='refunded',payout_status='not_eligible',schedule_version=schedule_version+1 where id=$1",
          [b.id],
        );
        await db.query(
          "insert into public.payments(booking_id,payer_id,kind,amount,status,idempotency_key) values($1,$2,'refund',$3,'paid',$4) on conflict do nothing",
          [b.id, b.payer_id, b.fee + b.platform_fee, `refund:${b.id}`],
        );
        await db.query("update public.jobs set status='closed' where id=$1", [
          b.job_id,
        ]);
        await emit(
          db,
          "booking.cancelled",
          "booking",
          b.id,
          u.id,
          await parties(db, b),
        );
        await emit(db, "refund.succeeded", "booking", b.id, u.id, [b.payer_id]);
      } else {
        ensure(
          !(await one(
            db,
            "select 1 from private.replacement_requests where original_booking_id=$1 and status in('open','confirmed')",
            [b.id],
          )),
          409,
          "Close the active replacement search or settle its booking before resuming the original booking.",
        );
        const participants = await rows(
          db,
          "select id,account_state from public.profiles where id=any($1::uuid[]) order by id for share",
          [[b.requester_id, b.practitioner_id, b.payer_id]],
        );
        ensure(
          participants.every((p) => p.account_state === "active"),
          409,
          "A booking participant account is closing or closed. Resolve settlement without resuming this booking.",
        );
        await db.query(
          "update public.bookings set status=case when ends_at<now() then 'awaiting_completion' else 'confirmed' end,payout_status='not_eligible' where id=$1",
          [b.id],
        );
      }
      const decidedCase = await one(
        db,
        "update public.cases set status='resolved',resolution=$2 where id=$1 returning *",
        [c.id, v.resolution],
      );
      await recordCaseDecision(db, decidedCase, b, u.id, v.action);
      await audit(db, u.id, `case.${v.action}`, c.id, {
        resolution: v.resolution,
        simulated: true,
      });
    });
    res.json({ ok: true, simulated: true });
  });
  app.post("/api/v1/admin/reviews/:id", async (req, res) => {
    const u = admin(req),
      approve = z.boolean().parse(req.body.approve);
    await transaction(async (db) => {
      const r = await one(
        db,
        "select * from public.reviews where id=$1 and status='pending' for update",
        [uuid.parse(req.params.id)],
      );
      ensure(r, 404, "Review not found.");
      await db.query("update public.reviews set status=$2 where id=$1", [
        r.id,
        approve ? "published" : "rejected",
      ]);
      await emit(
        db,
        approve ? "review.published" : "review.moderation_update",
        "booking",
        r.booking_id,
        u.id,
        [r.author_id, r.practitioner_id],
      );
      await audit(db, u.id, "review.moderated", r.id);
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/admin/deliveries/:id/reconcile", async (req, res) => {
    const u = admin(req);
    z.object({}).strict().parse(req.body);
    res.json(await reconcileLocalEmail(uuid.parse(req.params.id), u.id));
  });
  app.post("/api/v1/admin/deliveries/:id/retry", async (req, res) => {
    const u = admin(req);
    z.object({}).strict().parse(req.body);
    await transaction(async (db) => {
      const d = await one(
        db,
        "select * from private.deliveries where id=$1 for update",
        [uuid.parse(req.params.id)],
      );
      ensure(
        d && d.channel === "email" && d.status === "failed",
        409,
        "Only definitively failed email can be retried. Ambiguous deliveries require reconciliation.",
      );
      ensure(
        d.email_provider !== "ses",
        409,
        "SES retries require provider review; external sending is disabled in this local environment.",
      );
      await db.query(
        "update private.deliveries set status='queued',attempts=0,next_attempt_at=now(),error=null,claim_token=null,lease_expires_at=null,smtp_started_at=null,smtp_message_id=null,smtp_recipient=null,smtp_content_hash=null where id=$1",
        [d.id],
      );
      await audit(db, u.id, "delivery.retried", d.id);
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/admin/outbox/:id/retry", async (req, res) => {
    const u = admin(req);
    const reason = z.string().trim().min(10).max(2000).parse(req.body.reason);
    await transaction(async (db) => {
      const e = await one(
        db,
        "select * from private.outbox where id=$1 for update",
        [uuid.parse(req.params.id)],
      );
      ensure(
        e?.dead_lettered_at && !e.processed_at,
        409,
        "Only a held failed event can be replayed after its cause is resolved.",
      );
      await db.query(
        "update private.outbox set attempts=0,fanout_failures=0,error=null,dead_lettered_at=null,next_attempt_at=now(),replay_count=replay_count+1 where id=$1",
        [e.id],
      );
      await audit(db, u.id, "outbox.replayed", e.id, {
        reason,
        previous_attempts: e.attempts,
        previous_error: e.error,
      });
    });
    res.json({ ok: true });
  });
}
