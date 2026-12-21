import { ownershipList } from "./routes-ownership.ts";
import {
  teamConversationSnapshot,
  recordConversationAccessChange,
} from "./conversation-access-notices.ts";
import type { Express } from "express";
import { z } from "zod";
import { user } from "./auth.ts";
import { pool, rows, one, ensure, transaction, type DB } from "./db.ts";
import { emit, audit } from "./events.ts";
import { lockOrganisation } from "./organisation-lock.ts";
import { validInvitation } from "./invitation-context.ts";
import { emitInvitation } from "./invitation-lifecycle.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { uuid } from "./domain.ts";
import {
  organisationContexts,
  organisationLimit,
  ensureMembershipRoom,
} from "./organisation-context.ts";
async function owner(db: DB, id: string, uid: string) {
  uuid.parse(id);
  await lockOrganisation(db, id);
  ensure(
    await one(
      db,
      "select 1 from public.memberships where organisation_id=$1 and user_id=$2 and role='owner'",
      [id, uid],
    ),
    403,
    "Organisation owner access required.",
  );
}
export function organisationRoutes(app: Express) {
  app.get("/api/v1/organisations/contexts", async (req, res) => {
    res.json(await organisationContexts(pool, user(req).id));
  });
  app.get("/api/v1/organisations", async (req, res) => {
    const u = user(req),
      orgs = await rows(
        pool,
        "select o.*,m.role from public.organisations o join public.memberships m on m.organisation_id=o.id where m.user_id=$1",
        [u.id],
      );
    for (const o of orgs) {
      o.ownership_requests = await ownershipList(pool, o.id, u.id);
      if (o.role === "owner")
        o.sent_invitations = await rows(
          pool,
          "select id,invitee_email,role,status,expires_at,last_sent_at,generation from public.organisation_invites where organisation_id=$1 order by (status='pending') desc,created_at desc,id desc limit 50",
          [o.id],
        );
      o.members = await rows(
        pool,
        "select m.user_id,m.role,p.full_name,p.email from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=$1",
        [o.id],
      );
    }
    const invitations = await rows(
      pool,
      "select i.id,i.role,i.status,i.expires_at,i.inviter_id,i.organisation_id,o.name from public.organisation_invites i join public.organisations o on o.id=i.organisation_id where i.invitee_email=$1 and (i.invitee_id is null or i.invitee_id=$2) and i.status='pending' order by i.created_at desc limit 50",
      [u.auth_email_verified ? u.auth_email : "", u.id],
    );
    for (const i of invitations) i.can_respond = await validInvitation(pool, i);
    res.json({
      organisations: orgs,
      invitations,
      can_create: orgs.length < organisationLimit,
      membership_limit: organisationLimit,
    });
  });
  app.post("/api/v1/organisations", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          name: z.string().min(3).max(160),
          county: z.string().min(2).max(60),
        })
        .parse(req.body);
    const o = await transaction(async (db) => {
      await ensureMembershipRoom(db, u.id);
      const o = await one(
        db,
        "insert into public.organisations(name,county) values($1,$2) returning id",
        [v.name, v.county],
      );
      await db.query(
        "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner')",
        [o.id, u.id],
      );
      await audit(db, u.id, "organisation.created", o.id);
      await emit(db, "organisation.created", "organisation", o.id, u.id, [
        u.id,
      ]);
      return o;
    });
    res.status(201).json(o);
  });
  app.post("/api/v1/organisations/:id/invite", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
          role: z.enum(["manager", "finance"]),
        })
        .strict()
        .parse(req.body);
    const result = await transaction(async (db) => {
      const id = uuid.parse(req.params.id);
      await owner(db, id, u.id);
      ensure(
        v.email !== u.auth_email,
        400,
        "Choose another team member’s email address.",
      );
      const p = await one(
        db,
        "select id from public.profiles where lower(email)=$1",
        [v.email],
      );
      ensure(
        !p ||
          !(await one(
            db,
            "select 1 from public.memberships where organisation_id=$1 and user_id=$2",
            [id, p.id],
          )),
        409,
        "This person is already a member.",
      );
      const old = await one(
        db,
        "select * from public.organisation_invites where organisation_id=$1 and invitee_email=$2 and status='pending' for update",
        [id, v.email],
      );
      if (old && old.role === v.role && (await validInvitation(db, old)))
        return old;
      if (old) {
        await db.query(
          "update public.organisation_invites set status='revoked',responded_at=now() where id=$1",
          [old.id],
        );
        await emitInvitation(db, "organisation.invite_revoked", old, u.id);
      }
      const i = await one(
        db,
        "insert into public.organisation_invites(organisation_id,invitee_id,invitee_email,inviter_id,role,expires_at) values($1,$2,$3,$4,$5,clock_timestamp()+($6*interval '1 day')) returning *",
        [id, p?.id || null, v.email, u.id, v.role, policy.invitationDays],
      );
      await emitInvitation(db, "organisation.invited", i, u.id);
      await audit(db, u.id, "organisation.invited", id, {
        invitation_id: i.id,
        role: v.role,
      });
      return i;
    });
    res.json({ ok: true, id: result.id, expires_at: result.expires_at });
  });
  app.post(
    "/api/v1/organisations/:id/invitations/:inviteId/:action",
    async (req, res) => {
      const u = user(req),
        action = z.enum(["resend", "revoke"]).parse(req.params.action);
      z.object({}).strict().parse(req.body);
      await transaction(async (db) => {
        const org = uuid.parse(req.params.id);
        await owner(db, org, u.id);
        const i = await one(
          db,
          "select *,last_sent_at+( $3*interval '1 second')>clock_timestamp() cooling_down from public.organisation_invites where id=$1 and organisation_id=$2 for update",
          [
            uuid.parse(req.params.inviteId),
            org,
            policy.invitationResendSeconds,
          ],
        );
        ensure(i, 404, "Invitation not found.");
        if (action === "revoke" && i.status === "revoked") return;
        ensure(
          i.status === "pending",
          409,
          "Only pending invitations can be changed. Send a new invitation instead.",
        );
        if (action === "resend") {
          ensure(
            await validInvitation(db, i),
            409,
            "Invitation expired or owner access changed. Send a new invitation.",
          );
          ensure(
            !i.cooling_down,
            429,
            "Please wait one minute before resending this invitation.",
          );
          const updated = await one(
            db,
            "update public.organisation_invites set generation=generation+1,last_sent_at=clock_timestamp(),expires_at=clock_timestamp()+($2*interval '1 day') where id=$1 returning *",
            [i.id, policy.invitationDays],
          );
          await emitInvitation(db, "organisation.invite_resent", updated, u.id);
        } else {
          await db.query(
            "update public.organisation_invites set status='revoked',responded_at=now() where id=$1",
            [i.id],
          );
          await emitInvitation(db, "organisation.invite_revoked", i, u.id);
        }
        await audit(db, u.id, `organisation.invitation_${action}`, org, {
          invitation_id: i.id,
        });
      });
      res.json({ ok: true });
    },
  );
  app.post("/api/v1/invitations/:id/respond", async (req, res) => {
    const u = user(req),
      { accept } = z.object({ accept: z.boolean() }).strict().parse(req.body);
    await transaction(async (db) => {
      const hint = await one(
        db,
        "select organisation_id from public.organisation_invites where id=$1",
        [uuid.parse(req.params.id)],
      );
      ensure(hint, 404, "Invitation not found.");
      await lockOrganisation(db, hint.organisation_id);
      await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        `membership-user:${u.id}`,
      ]);
      const i = await one(
        db,
        "select * from public.organisation_invites where id=$1 for update",
        [req.params.id],
      );
      ensure(
        i &&
          u.auth_email_verified &&
          i.invitee_email === u.auth_email &&
          u.email.toLowerCase() === u.auth_email &&
          (!i.invitee_id || i.invitee_id === u.id),
        404,
        "Invitation not found.",
      );
      if (i.status === (accept ? "accepted" : "declined")) return;
      ensure(
        await validInvitation(db, i),
        409,
        "This invitation is no longer available. Ask the owner for a new invitation.",
      );
      if (accept) {
        ensure(
          !(await one(
            db,
            "select 1 from public.memberships where user_id=$1 and organisation_id=$2",
            [u.id, i.organisation_id],
          )),
          409,
          "This account already belongs to this organisation. Ask its owner to change the existing role.",
        );
        await ensureMembershipRoom(db, u.id);
        const conversationsBefore = await teamConversationSnapshot(
          db,
          i.organisation_id,
          u.id,
        );
        await db.query(
          "insert into public.memberships(organisation_id,user_id,role) values($1,$2,$3)",
          [i.organisation_id, u.id, i.role],
        );
        await recordConversationAccessChange(
          db,
          i.organisation_id,
          u.id,
          u.id,
          conversationsBefore,
        );
      }
      const updated = await one(
        db,
        "update public.organisation_invites set invitee_id=$2,status=$3,responded_at=now() where id=$1 returning *",
        [i.id, u.id, accept ? "accepted" : "declined"],
      );
      await emitInvitation(
        db,
        accept
          ? "organisation.invite_accepted"
          : "organisation.invite_declined",
        updated,
        u.id,
      );
      await audit(
        db,
        u.id,
        "organisation.invitation_responded",
        i.organisation_id,
        { invitation_id: i.id, accepted: accept },
      );
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/organisations/:id/members/:uid", async (req, res) => {
    const u = user(req),
      role = z.enum(["manager", "finance", "remove"]).parse(req.body.role);
    await transaction(async (db) => {
      const id = uuid.parse(req.params.id),
        uid = uuid.parse(req.params.uid);
      await owner(db, id, u.id);
      ensure(
        uid !== u.id,
        400,
        "The owner cannot remove or demote themselves.",
      );
      const m = await one(
        db,
        "select * from public.memberships where organisation_id=$1 and user_id=$2 and role<>'owner' for update",
        [id, uid],
      );
      ensure(m, 404, "Member not found.");
      if (role === m.role) return;
      ensure(
        !(await one(
          db,
          "select 1 from public.bookings b join public.jobs j on j.id=b.job_id where j.organisation_id=$1 and b.payer_id=$2 and b.status in ('awaiting_payment','confirmed','awaiting_completion','disputed')",
          [id, uid],
        )),
        409,
        "Resolve assigned payments before changing this member.",
      );
      ensure(
        role === "manager" ||
          !(await one(
            db,
            "select 1 from public.bookings b join public.jobs j on j.id=b.job_id where j.organisation_id=$1 and b.requester_id=$2 and b.status in ('awaiting_payment','confirmed','awaiting_completion','disputed')",
            [id, uid],
          )),
        409,
        "Resolve this member's booking completion responsibilities before removing or demoting them.",
      );
      const conversationsBefore = await teamConversationSnapshot(db, id, uid);
      if (role === "remove")
        await db.query(
          "delete from public.memberships where organisation_id=$1 and user_id=$2",
          [id, uid],
        );
      else
        await db.query(
          "update public.memberships set role=$3 where organisation_id=$1 and user_id=$2",
          [id, uid, role],
        );
      await recordConversationAccessChange(
        db,
        id,
        uid,
        u.id,
        conversationsBefore,
      );
      await emit(
        db,
        role === "remove"
          ? "organisation.member_removed"
          : "organisation.role_changed",
        "organisation",
        id,
        u.id,
        [uid, u.id],
      );
      await audit(db, u.id, "organisation.member_changed", id, {
        member: uid,
        role,
      });
    });
    res.json({ ok: true });
  });
}
