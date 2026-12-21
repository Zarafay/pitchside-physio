import type { Express } from "express";
import { z } from "zod";
import { admin } from "./auth.ts";
import { one, rows, transaction, ensure } from "./db.ts";
import { uuid } from "./domain.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const d = new Date(v + "T00:00:00Z");
    return Number.isFinite(+d) && d.toISOString().slice(0, 10) === v;
  })
  .optional();
export const directoryQuery = z
  .object({
    q: z.string().trim().max(160).default(""),
    county: z.string().trim().max(60).default(""),
    kind: z
      .enum([
        "",
        "user",
        "practitioner",
        "organiser",
        "organisation",
        "administrator",
      ])
      .default(""),
    status: z
      .enum([
        "",
        "pending",
        "needs_information",
        "verified",
        "restricted",
        "suspended",
      ])
      .default(""),
    state: z.enum(["", "active", "closing", "closed"]).default(""),
    from: day,
    to: day,
    account: uuid.optional(),
    page: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .refine(
    (v) => !v.from || !v.to || v.from <= v.to,
    "Start date must not follow end date",
  );
const source = `with directory as (
 select id,full_name name,email,county,verification_status status,profession,is_admin,account_state,
 case when is_admin then 'administrator' when is_practitioner then 'practitioner' else 'organiser' end kind,created_at from public.profiles
 union all select id,name,null,county,null,null,false,null,'organisation',created_at from public.organisations)`;
const where = `($1='' or concat(name,' ',email,' ',county) ilike $2)
 and ($3='' or kind=$3 or ($3='user' and kind<>'organisation'))
 and ($4::uuid is null or (id=$4 and kind<>'organisation'))
 and ($5='' or county=$5) and ($6='' or status=$6) and ($7='' or account_state=$7)
 and ($8::date is null or created_at>=($8::date::timestamp at time zone 'Europe/Dublin'))
 and ($9::date is null or created_at<(($9::date+1)::timestamp at time zone 'Europe/Dublin'))`;
export async function readDirectory(input: unknown, exporting = false) {
  const v = directoryQuery.parse(input),
    params = [
      v.q,
      `%${v.q.replace(/[\\%_]/g, "\\$&")}%`,
      v.kind,
      v.account ?? null,
      v.county,
      v.status,
      v.state,
      v.from ?? null,
      v.to ?? null,
    ];
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    const total = (
      await one(
        db,
        `${source} select count(*)::int n from directory where ${where}`,
        params,
      )
    ).n;
    ensure(
      !exporting || total <= 5000,
      422,
      "Export is limited to 5,000 matching records. Narrow the filters and try again.",
    );
    const items = await rows(
      db,
      `${source} select * from directory where ${where} order by created_at desc,id desc limit $10 offset $11`,
      [...params, exporting ? 5000 : 25, exporting ? 0 : (v.page - 1) * 25],
    );
    return { items, total, page: v.page, page_size: 25 };
  });
}
export function directoryCSV(items: any[]) {
  const keys = [
    "id",
    "name",
    "email",
    "kind",
    "county",
    "profession",
    "status",
    "account_state",
    "created_at",
  ];
  const cell = (value: unknown) => {
    let s = value instanceof Date ? value.toISOString() : String(value ?? "");
    if (/^[\s]*[=+\-@]|^[\t\r\n]/.test(s)) s = "'" + s;
    return '"' + s.replaceAll('"', '""') + '"';
  };
  return (
    "\uFEFF" +
    [
      keys.map(cell).join(","),
      ...items.map((item) => keys.map((k) => cell(item[k])).join(",")),
    ].join("\r\n") +
    "\r\n"
  );
}
export function adminDirectoryRoutes(app: Express) {
  app.get("/api/v1/admin/directory/export", async (req, res) => {
    const actor = admin(req),
      result = await readDirectory(req.query, true);
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_directory_export",
      null,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="pitchside-accounts.csv"',
    );
    res.type("text/csv").send(directoryCSV(result.items));
  });
  app.get("/api/v1/admin/users/:id/summary", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id);
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const profile = await one(
        db,
        "select id,full_name,email,profession,county,bio,experience_years,sports,preferred_counties,is_admin,is_practitioner,verification_status,account_state,created_at from public.profiles where id=$1",
        [id],
      );
      ensure(profile, 404, "Account not found");
      const counts = await one(
        db,
        `select
    (select count(*)::int from public.jobs where owner_id=$1) jobs,
    (select count(*)::int from public.bookings where requester_id=$1 or practitioner_id=$1 or payer_id=$1) bookings,
    (select count(*)::int from public.bookings where status='completed' and (requester_id=$1 or practitioner_id=$1)) completed,
    (select count(*)::int from public.credentials where user_id=$1) credentials,
    (select count(*)::int from private.moderation_flags where user_id=$1 and state='open') open_flags`,
        [id],
      );
      const rating = await one(
        db,
        "select count(*)::int review_count,round(avg(rating),1) average_rating from public.reviews where practitioner_id=$1 and status='published'",
        [id],
      );
      const badges = await rows(
        db,
        "select b.id,b.name,b.description,a.source,a.created_at from private.badge_awards a join private.marketplace_badges b on b.id=a.badge_id where a.user_id=$1 and a.revoked_at is null and b.active order by a.created_at desc limit 20",
        [id],
      );
      const organisations = await rows(
        db,
        "select o.id,o.name,m.role from public.memberships m join public.organisations o on o.id=m.organisation_id where m.user_id=$1 order by o.name,o.id limit 20",
        [id],
      );
      return { profile, counts, rating, badges, organisations };
    });
    await auditStaffRead(
      actor,
      req.authSessionId,
      "admin_account_summary",
      id,
      "admin",
    );
    res.setHeader("Cache-Control", "no-store");
    res.json(result);
  });
}
