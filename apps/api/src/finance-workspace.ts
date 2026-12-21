import type { Express } from "express";
import { financeStaff } from "./auth.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
import { rows, pool, transaction } from "./db.ts";
import { readAdminPage } from "./admin-page.ts";
import { providerDeadlineStateSQL } from "./payments/provider-dispute-deadlines.ts";
export async function financeSummary() {
  return {
    finance: await rows(
      pool,
      `select p.provider,
 coalesce(sum(p.amount) filter(where p.kind='fixture'),0)::text booking_gross_minor,
 coalesce(sum(b.platform_fee) filter(where p.kind='fixture'),0)::text platform_fees_gross_minor,
 coalesce(sum(p.amount) filter(where p.kind='advert'),0)::text advert_gross_minor,
 coalesce(sum(p.amount) filter(where p.kind='refund'),0)::text refunds_minor,
 coalesce(sum(p.amount) filter(where p.kind='payout'),0)::text payouts_minor
 from public.payments p left join public.bookings b on b.id=p.booking_id where p.status='paid' group by p.provider order by p.provider`,
    ),
    currency: "EUR",
    processing_fees_minor: null,
  };
}
export function financeWorkspaceRoutes(app: Express) {
  app.get("/api/v1/admin/finance/summary", async (req, res) => {
    const u = financeStaff(req),
      result = await financeSummary();
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_summary",
      null,
      "finance",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.get("/api/v1/admin/finance/disputes", async (req, res) => {
    const u = financeStaff(req);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      return readAdminPage(
        db,
        {
          sql: `select c.id,c.booking_id,c.status case_status,j.title,d.id provider_dispute_id,d.status,d.amount,d.currency,d.evidence_due_at,d.balance_review_reason,${providerDeadlineStateSQL()} evidence_deadline_state,c.created_at queue_time,concat(c.id,' ',c.booking_id,' ',j.title,' ',d.id) search_text
   from private.provider_disputes d join public.cases c on c.id=d.case_id join public.bookings b on b.id=c.booking_id join public.jobs j on j.id=b.job_id`,
          newest: true,
        },
        [["all", "Provider disputes"]],
        ["finance-disputes"],
        req.query,
      );
    });
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_disputes",
      null,
      "finance",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
}
