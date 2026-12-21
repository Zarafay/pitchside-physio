import { adminClubRoutes } from "./admin-clubs.ts";
import { adminDirectoryRoutes, readDirectory } from "./admin-directory.ts";
import { adminAnalyticsRoutes } from "./admin-analytics.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
import { readAdminHistory } from "./admin-history.ts";
import type { Express } from "express";
import { z } from "zod";
import { admin, financeStaff } from "./auth.ts";
import { pool, one, rows, transaction, ensure } from "./db.ts";
import { getJob, jobManagers, uuid } from "./domain.ts";
import { audit, emit } from "./events.ts";

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const d = new Date(value + "T00:00:00Z");
    return Number.isFinite(+d) && d.toISOString().slice(0, 10) === value;
  })
  .optional();
const filters = z
  .object({
    q: z.string().max(160).default(""),
    sport: z.string().max(60).default(""),
    county: z.string().max(60).default(""),
    status: z.string().max(40).default(""),
    type: z.enum(["", "fixture", "seasonal", "yearly"]).default(""),
    from: day,
    to: day,
    page: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .refine(
    (v) => !v.from || !v.to || v.from <= v.to,
    "Start date must not follow end date",
  );
const literalSearch = (s: string) => `%${s.replace(/[\\%_]/g, "\\$&")}%`;
// Every string cell is quoted and formula-shaped values are prefixed. Downloads
// contain ledger facts, not inferred provider fees or net revenue.
export function csvCell(value: unknown) {
  let s = String(value ?? "");
  if (/^[\s]*[=+\-@]|^[\t\r\n]/.test(s)) s = "'" + s;
  return `"${s.replaceAll('"', '""')}"`;
}
export function adminManagementRoutes(app: Express) {
  adminAnalyticsRoutes(app);
  adminDirectoryRoutes(app);
  adminClubRoutes(app);
  app.get("/api/v1/admin/directory", async (req, res) => {
    const u = admin(req);
    const account = uuid.optional().parse(req.query.account);
    const result = await readDirectory(req.query);
    await auditStaffRead(
      u,
      req.authSessionId,
      "admin_directory",
      account ?? null,
      "admin",
    );
    res.json(result);
  });
  app.get("/api/v1/admin/users/:id/history", async (req, res) => {
    const u = admin(req);
    const id = uuid.parse(req.params.id);
    const result = await readAdminHistory(id, req.query);
    await auditStaffRead(u, req.authSessionId, "admin_history", id, "admin");
    res.json(result);
  });
  app.get("/api/v1/admin/overview", async (req, res) => {
    const u = admin(req);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      return {
        counts: await one(
          db,
          `select
          (select count(*)::int from public.profiles) users,
          (select count(*)::int from private.moderation_flags where state='open') open_flags,
          (select count(*)::int from public.profiles where is_practitioner) practitioners,
          (select count(*)::int from public.organisations) organisations,
          (select count(*)::int from public.jobs where status='open' and removed_at is null and
            (case when cover_type='fixture' then starts_at else application_deadline end)>now()) active_jobs,
          (select count(*)::int from public.bookings where status='confirmed') confirmed_bookings,
          (select count(*)::int from public.bookings where status='completed') completed_bookings,
          (select count(*)::int from public.profiles where is_practitioner and verification_status='pending') awaiting_verification`,
        ),
        finance: await rows(
          db,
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
    });
    await auditStaffRead(u, req.authSessionId, "admin_overview", null, "admin");
    res.json(result);
  });
  app.get("/api/v1/admin/jobs", async (req, res) => {
    const u = admin(req);
    const v = filters.parse(req.query);
    const where = `($1='' or concat(j.title,' ',p.full_name,' ',o.name) ilike $2)
      and ($3='' or j.sport=$3) and ($4='' or j.county=$4)
      and ($5='' or j.status=$5) and ($6='' or j.cover_type=$6)
      and ($7::date is null or j.starts_at>=($7::date::timestamp at time zone 'Europe/Dublin'))
      and ($8::date is null or j.starts_at<(($8::date+1)::timestamp at time zone 'Europe/Dublin'))`;
    const params = [
      v.q,
      literalSearch(v.q),
      v.sport,
      v.county,
      v.status,
      v.type,
      v.from ?? null,
      v.to ?? null,
    ];
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const join =
        "from public.jobs j join public.profiles p on p.id=j.owner_id left join public.organisations o on o.id=j.organisation_id";
      return {
        items: await rows(
          db,
          `select j.id,j.title,j.sport,j.county,j.starts_at,j.cover_type,j.status,j.removed_at,
        p.full_name organiser,o.name organisation_name,
        (select count(*)::int from public.quotes q where q.job_id=j.id and q.status not in ('withdrawn','unsuccessful')) quote_count,
        (select count(*)::int from public.applications a where a.job_id=j.id and a.status<>'withdrawn') application_count
        ${join} where ${where} order by j.created_at desc,j.id desc limit 25 offset $9`,
          [...params, (v.page - 1) * 25],
        ),
        total: (
          await one(db, `select count(*)::int n ${join} where ${where}`, params)
        ).n,
        page: v.page,
        page_size: 25,
      };
    });
    await auditStaffRead(u, req.authSessionId, "admin_jobs", null, "admin");
    res.json(result);
  });
  app.post("/api/v1/admin/jobs/:id/remove", async (req, res) => {
    const u = admin(req),
      reason = z.string().trim().min(10).max(2000).parse(req.body.reason);
    await transaction(async (db) => {
      const j = await getJob(db, uuid.parse(req.params.id), true);
      if (j.removed_at) return;
      ensure(
        !["reserved", "filled"].includes(j.status) &&
          !(await one(
            db,
            "select 1 from public.bookings where job_id=$1 and status<>'cancelled'",
            [j.id],
          )),
        409,
        "Review the booking through a case before removing this advertisement.",
      );
      await db.query(
        "update public.jobs set status='closed',removed_at=now(),removed_by=$2,removal_reason=$3,version=version+1 where id=$1",
        [j.id, u.id, reason],
      );
      const candidates = await rows(
        db,
        "select practitioner_id from public.quotes where job_id=$1 union select practitioner_id from public.applications where job_id=$1",
        [j.id],
      );
      await emit(db, "job.removed_by_admin", "job", j.id, u.id, [
        ...(await jobManagers(db, j)),
        ...candidates.map((p) => p.practitioner_id),
      ]);
      await audit(db, u.id, "job.removed_by_admin", j.id, {
        reason,
        previous_status: j.status,
      });
    });
    res.json({ ok: true });
  });
  app.get("/api/v1/admin/bookings", async (req, res) => {
    const u = financeStaff(req);
    const v = filters.parse(req.query);
    const where = `($1='' or concat(b.id,' ',j.title,' ',r.full_name,' ',case when b.identity_revealed_at is not null then p.full_name else '' end,' ',payer.full_name) ilike $2)
      and ($3='' or b.status=$3) and ($4::date is null or j.starts_at>=($4::date::timestamp at time zone 'Europe/Dublin'))
      and ($5::date is null or j.starts_at<(($5::date+1)::timestamp at time zone 'Europe/Dublin'))`;
    const params = [
      v.q,
      literalSearch(v.q),
      v.status,
      v.from ?? null,
      v.to ?? null,
    ];
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const join =
        "from public.bookings b join public.jobs j on j.id=b.job_id join public.profiles r on r.id=b.requester_id join public.profiles p on p.id=b.practitioner_id join public.profiles payer on payer.id=b.payer_id";
      return {
        items: await rows(
          db,
          `select b.id,j.title,j.starts_at,b.ends_at,b.status,b.fee,b.platform_fee,b.currency,b.payment_status,b.payout_status,b.payment_provider,r.full_name organiser,payer.full_name payer,
        case when b.identity_revealed_at is not null then p.full_name else 'Identity available after payment' end practitioner
        ${join} where ${where} order by b.created_at desc,b.id desc limit 25 offset $6`,
          [...params, (v.page - 1) * 25],
        ),
        total: (
          await one(db, `select count(*)::int n ${join} where ${where}`, params)
        ).n,
        page: v.page,
        page_size: 25,
      };
    });
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_bookings",
      null,
      "finance",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
  app.get("/api/v1/admin/finance/export", async (req, res) => {
    const u = financeStaff(req),
      v = filters.parse(req.query);
    const data = await transaction(async (db) => {
      await db.query("set transaction isolation level repeatable read");
      const records = await rows(
        db,
        `select p.id,p.created_at,p.provider,p.kind,p.status,p.amount,p.booking_id,p.job_id,
        coalesce(j.title,bj.title,'') title,coalesce(b.currency,'EUR') currency
        from public.payments p left join public.bookings b on b.id=p.booking_id
        left join public.jobs j on j.id=p.job_id left join public.jobs bj on bj.id=b.job_id
        where ($1::date is null or p.created_at>=($1::date::timestamp at time zone 'Europe/Dublin'))
          and ($2::date is null or p.created_at<(($2::date+1)::timestamp at time zone 'Europe/Dublin'))
        order by p.created_at,p.id limit 10001`,
        [v.from ?? null, v.to ?? null],
      );
      ensure(
        records.length <= 10000,
        422,
        "Choose a narrower date range; this export exceeds 10,000 ledger entries.",
      );
      await audit(db, u.id, "finance.exported", null, {
        from: v.from ?? null,
        to: v.to ?? null,
        rows: records.length,
      });
      return records;
    });
    await auditStaffRead(
      u,
      req.authSessionId,
      "finance_ledger",
      null,
      "finance",
    );
    const columns = [
      "id",
      "created_at",
      "provider",
      "kind",
      "status",
      "amount_minor",
      "currency",
      "booking_id",
      "job_id",
      "title",
    ];
    const lines = [
      columns.map(csvCell).join(","),
      ...data.map((p) =>
        [
          p.id,
          new Date(p.created_at).toISOString(),
          p.provider,
          p.kind,
          p.status,
          p.amount,
          p.currency,
          p.booking_id,
          p.job_id,
          p.title,
        ]
          .map(csvCell)
          .join(","),
      ),
    ];
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="pitchside-financial-ledger.csv"',
    );
    res.setHeader("Cache-Control", "no-store");
    res.type("text/csv").send(lines.join("\r\n") + "\r\n");
  });
}
