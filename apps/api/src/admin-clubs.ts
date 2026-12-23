import type { Express } from "express";
import { z } from "zod";
import { clubStates } from "@pitchside/contracts/admin-clubs";
import { admin } from "./auth.ts";
import { requireCurrentAdministrator } from "./account-status.ts";
import { uuid } from "./domain.ts";
import { transaction, one, ensure } from "./db.ts";
import { audit } from "./events.ts";
const queryShape = z
  .object({
    view: z
      .enum(["members", "jobs", "bookings", "invitations"])
      .default("members"),
    page: z.coerce.number().int().min(1).max(10000).default(1),
    q: z.string().trim().max(120).default(""),
    state: z.string().default("all"),
    role: z.enum(["all", "owner", "manager", "finance"]).default("all"),
  })
  .strict()
  .superRefine((v, c) => {
    if (!clubStates[v.view].includes(v.state))
      c.addIssue({
        code: "custom",
        message: "Choose a status for this club view",
      });
    if (v.view !== "members" && v.role !== "all")
      c.addIssue({
        code: "custom",
        message: "Role filters apply to members only",
      });
  });
const available =
  "p.account_state='active' and p.verification_status<>'suspended'";
const liveJob =
  "j.status='open' and j.removed_at is null and (case when j.cover_type='fixture' then j.starts_at else j.application_deadline end)>now()";
export function adminClubRoutes(app: Express) {
  app.get("/api/v1/admin/clubs/:id", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      v = queryShape.parse(req.query);
    const result = await transaction(async (db) => {
      await db.query("set local statement_timeout='10s'");
      await requireCurrentAdministrator(db, actor.id, req.authSessionId);
      const club = await one(
        db,
        "select id,name,county,created_at from public.organisations where id=$1",
        [id],
      );
      ensure(club, 404, "Club not found");
      const counts = await one(
        db,
        `select
    (select count(*)::int from public.memberships where organisation_id=$1) members,
    (select count(*)::int from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=$1 and m.role='owner' and ${available}) available_owners,
    (select count(*)::int from public.jobs where organisation_id=$1) jobs,
    (select count(*)::int from public.jobs j where j.organisation_id=$1 and ${liveJob}) active_jobs,
    (select count(*)::int from public.bookings b join public.jobs j on j.id=b.job_id where j.organisation_id=$1) bookings,
    (select count(*)::int from public.bookings b join public.jobs j on j.id=b.job_id where j.organisation_id=$1 and b.status='confirmed' and b.starts_at>now()) upcoming_bookings,
    (select count(*)::int from public.cases c join public.bookings b on b.id=c.booking_id join public.jobs j on j.id=b.job_id where j.organisation_id=$1 and c.status<>'resolved') open_cases,
    (select count(*)::int from public.organisation_invites where organisation_id=$1 and status='pending' and expires_at>now()) pending_invitations`,
        [id],
      );
      let source: string;
      if (v.view === "members")
        source = `select p.id,p.full_name,p.email,m.role,p.account_state,p.verification_status,p.is_practitioner,
    (${available}) available,p.created_at sort_at
    from public.memberships m join public.profiles p on p.id=m.user_id
    where m.organisation_id=$1 and ($2='' or strpos(lower(p.full_name||' '||p.email),lower($2))>0)
    and ($3='all' or ($3='active' and (${available})) or ($3='unavailable' and not (${available})))
    and ($4='all' or m.role=$4)`;
      else if (v.view === "jobs")
        source = `select j.id,j.title,j.sport,j.county,j.cover_type,j.status,j.starts_at,j.application_deadline,j.removed_at,j.owner_id,j.payer_id,
    owner.full_name owner_name,payer.full_name payer_name,
    (select count(*)::int from public.quotes q where q.job_id=j.id and q.status<>'withdrawn') quotes,
    (select count(*)::int from public.applications a where a.job_id=j.id and a.status<>'withdrawn') applicants,j.created_at sort_at
    from public.jobs j join public.profiles owner on owner.id=j.owner_id join public.profiles payer on payer.id=j.payer_id
    where j.organisation_id=$1 and ($2='' or strpos(lower(j.title||' '||j.sport||' '||j.county),lower($2))>0)
    and ($3='all' or ($3='removed' and j.removed_at is not null) or ($3='active' and ${liveJob}) or (j.removed_at is null and j.status=$3)) and $4='all'`;
      else if (v.view === "bookings")
        source = `select b.id,b.job_id,j.title,j.sport,j.county,b.status,b.payment_status,b.payout_status,b.starts_at,b.ends_at,j.end_estimated,b.fee,b.platform_fee,b.currency,b.payer_id,
    payer.full_name payer_name,case when b.identity_revealed_at is not null then practitioner.full_name else null end practitioner_name,
    (select count(*)::int from public.cases c where c.booking_id=b.id and c.status<>'resolved') open_cases,b.created_at sort_at
    from public.bookings b join public.jobs j on j.id=b.job_id join public.profiles payer on payer.id=b.payer_id join public.profiles practitioner on practitioner.id=b.practitioner_id
    where j.organisation_id=$1 and ($2='' or strpos(lower(j.title||' '||j.sport||' '||j.county),lower($2))>0)
    and ($3='all' or b.status=$3) and $4='all'`;
      else
        source = `select i.id,i.invitee_email,i.role,case when i.status='pending' and i.expires_at<=now() then 'expired' else i.status end status,i.expires_at,i.responded_at,
    p.full_name invited_by,i.created_at sort_at
    from public.organisation_invites i left join public.profiles p on p.id=i.inviter_id
    where i.organisation_id=$1 and ($2='' or strpos(lower(i.invitee_email),lower($2))>0)
    and ($3='all' or (case when i.status='pending' and i.expires_at<=now() then 'expired' else i.status end)=$3) and $4='all'`;
      const list = await one(
        db,
        `with matching as (${source}), page_rows as (select * from matching order by sort_at desc,id desc limit 25 offset $5)
    select (select count(*)::int from matching) total,coalesce((select jsonb_agg(to_jsonb(page_rows)-'sort_at' order by sort_at desc,id desc) from page_rows),'[]'::jsonb) items`,
        [id, v.q, v.state, v.role, (v.page - 1) * 25],
      );
      await audit(db, actor.id, "admin.club_viewed", id, {
        view: v.view,
        page: v.page,
        state: v.state,
        role: v.role,
        search_used: !!v.q,
      });
      return {
        club,
        counts,
        ...list,
        view: v.view,
        page: v.page,
        page_size: 25,
      };
    });
    res.json(result);
  });
}
