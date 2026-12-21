import type { Express } from "express";
import { DateTime } from "luxon";
import { z } from "zod";
import { admin } from "./auth.ts";
import { one, rows, transaction } from "./db.ts";
import { auditStaffRead } from "./staff-read-audit.ts";

const zone = "Europe/Dublin";
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (v) => Number(v.slice(0, 4)) >= 1 && DateTime.fromISO(v, { zone }).isValid,
    "Invalid calendar date",
  );
export function analyticsRange(input: unknown) {
  const today = DateTime.now().setZone(zone).startOf("day");
  const v = z
    .object({ from: day.optional(), to: day.optional() })
    .strict()
    .parse(input);
  const to = v.to || today.toISODate()!;
  const from =
    v.from || DateTime.fromISO(to, { zone }).minus({ days: 29 }).toISODate()!;
  return z
    .object({ from: day, to: day })
    .refine((v) => v.from <= v.to, "Start date must not follow end date")
    .refine(
      (v) =>
        DateTime.fromISO(v.to, { zone }).diff(
          DateTime.fromISO(v.from, { zone }),
          "days",
        ).days < 366,
      "Choose at most 366 calendar days",
    )
    .refine(
      (v) => v.to <= today.toISODate()!,
      "End date cannot be in the future",
    )
    .parse({ from, to });
}
const bounds = `with bounds as (select $1::date::timestamp at time zone 'Europe/Dublin' lo,($2::date+1)::timestamp at time zone 'Europe/Dublin' hi)`;
export async function readAdminAnalytics(input: unknown) {
  const range = analyticsRange(input);
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    const params = [range.from, range.to];
    const daily = await rows(
      db,
      `${bounds},
      days as (select $1::date+i as day from generate_series(0,$2::date-$1::date) i),
      accounts as (select (created_at at time zone 'Europe/Dublin')::date as day,count(*)::int accounts,count(*) filter(where is_practitioner and not is_admin)::int practitioners from public.profiles,bounds where created_at>=lo and created_at<hi group by 1),
      jobs as (select (created_at at time zone 'Europe/Dublin')::date as day,count(*)::int jobs,count(*) filter(where cover_type='fixture')::int fixtures,count(*) filter(where cover_type<>'fixture')::int adverts from public.jobs,bounds where created_at>=lo and created_at<hi group by 1),
      bookings as (select (created_at at time zone 'Europe/Dublin')::date as day,count(*)::int bookings from public.bookings,bounds where created_at>=lo and created_at<hi group by 1)
      select to_char(d.day,'YYYY-MM-DD') as day,coalesce(a.accounts,0) accounts,coalesce(a.practitioners,0) practitioners,coalesce(j.jobs,0) jobs,coalesce(j.fixtures,0) fixtures,coalesce(j.adverts,0) adverts,coalesce(b.bookings,0) bookings
      from days d left join accounts a using(day) left join jobs j using(day) left join bookings b using(day) order by d.day`,
      params,
    );
    const cohort = await one(
      db,
      `${bounds}, cohort as (
      select j.id,exists(select 1 from public.quotes q where q.job_id=j.id) quoted,
        exists(select 1 from public.bookings b where b.job_id=j.id and b.identity_revealed_at is not null) paid
      from public.jobs j,bounds where j.cover_type='fixture' and j.created_at>=lo and j.created_at<hi)
      select count(*)::int fixtures,count(*) filter(where quoted)::int with_quotes,count(*) filter(where paid)::int with_paid_booking from cohort`,
      params,
    );
    const counties = await rows(
      db,
      `${bounds} select coalesce(nullif(trim(j.county),''),'Not specified') county,count(*)::int jobs,count(*) filter(where j.cover_type='fixture')::int fixtures,count(*) filter(where j.cover_type<>'fixture')::int adverts from public.jobs j,bounds where j.created_at>=lo and j.created_at<hi group by 1 order by jobs desc,county`,
      params,
    );
    const snapshot = await one(
      db,
      `select now() as_of,
      (select count(*)::int from public.profiles where is_practitioner and not is_admin and account_state='active' and verification_status='verified') verified_practitioners,
      (select count(*)::int from public.jobs where status='open' and removed_at is null and (case when cover_type='fixture' then arrival_at else application_deadline end)>now()) open_jobs,
      (select count(*)::int from private.moderation_flags where state='open') open_flags`,
    );
    const totals = daily.reduce(
      (sum, row) => {
        for (const k of [
          "accounts",
          "practitioners",
          "jobs",
          "fixtures",
          "adverts",
          "bookings",
        ])
          sum[k] = (sum[k] || 0) + row[k];
        return sum;
      },
      {} as Record<string, number>,
    );
    return { range, timezone: zone, totals, daily, cohort, counties, snapshot };
  });
}
export function adminAnalyticsRoutes(app: Express) {
  app.get("/api/v1/admin/analytics", async (req, res) => {
    const actor = admin(req);
    const result = await readAdminAnalytics(req.query);
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_analytics",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
}
