import { confirmPassword } from "./confirm-password.ts";
import type { Express } from "express";
import { z } from "zod";
import { user } from "./auth.ts";
import { pool, one, rows, ensure, transaction, type DB } from "./db.ts";
import { lockOrganisation } from "./organisation-lock.ts";
import { validOwnership } from "./ownership-context.ts";
import { finishOwnership } from "./ownership-lifecycle.ts";
import { emit, audit } from "./events.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
async function currentOwner(db: DB, org: string, uid: string) {
  ensure(
    await one(
      db,
      "select 1 from public.memberships where organisation_id=$1 and user_id=$2 and role='owner'",
      [org, uid],
    ),
    403,
    "Organisation owner access required.",
  );
}
export async function ownershipList(db: DB, org: string, uid: string) {
  const list = await rows(
    db,
    `select r.id,r.proposer_id,r.target_id,r.status,r.expires_at,r.created_at,r.proposer_revision,r.target_revision,r.organisation_id,
  p.full_name proposer_name,t.full_name target_name from private.ownership_requests r join public.profiles p on p.id=r.proposer_id join public.profiles t on t.id=r.target_id
  where r.organisation_id=$1 and ($2 in(r.proposer_id,r.target_id) or exists(select 1 from public.memberships m where m.organisation_id=$1 and m.user_id=$2 and m.role='owner'))
  order by (r.status='pending') desc,r.created_at desc,r.id desc limit 20`,
    [org, uid],
  );
  return Promise.all(
    list.map(async (r) => {
      const { proposer_revision, target_revision, organisation_id, ...safe } =
        r;
      return {
        ...safe,
        is_target: uid === r.target_id,
        can_accept: uid === r.target_id && (await validOwnership(db, r)),
        can_cancel:
          r.status === "pending" &&
          !!(await one(
            db,
            "select 1 from public.memberships where organisation_id=$1 and user_id=$2 and role='owner'",
            [org, uid],
          )),
      };
    }),
  );
}
export function ownershipRoutes(app: Express) {
  app.post("/api/v1/organisations/:id/ownership", async (req, res) => {
    const u = user(req),
      org = z.uuid().parse(req.params.id),
      v = z
        .object({ target_id: z.uuid(), password: z.string().min(1).max(256) })
        .strict()
        .parse(req.body);
    await currentOwner(pool, org, u.id);
    await confirmPassword(u, v.password);
    const r = await transaction(async (db) => {
      await lockOrganisation(db, org);
      await currentOwner(db, org, u.id);
      const memberships = await rows(
        db,
        "select m.*,p.verification_status from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=$1 and (m.user_id=$2 or m.role='owner')",
        [org, v.target_id],
      );
      const source = memberships.find((m) => m.user_id === u.id),
        target = memberships.find((m) => m.user_id === v.target_id);
      ensure(
        memberships.filter((m) => m.role === "owner").length === 1,
        409,
        "This workspace needs an ownership review before handover.",
      );
      ensure(
        target &&
          target.user_id !== u.id &&
          ["manager", "finance"].includes(target.role) &&
          target.verification_status !== "suspended",
        409,
        "Choose a current active manager or finance member.",
      );
      const old = await one(
        db,
        "select *,expires_at<=clock_timestamp() expired from private.ownership_requests where organisation_id=$1 and status='pending' for update",
        [org],
      );
      if (old && (await validOwnership(db, old))) {
        ensure(
          old.target_id === v.target_id,
          409,
          "Cancel the pending handover before choosing another member.",
        );
        return old;
      }
      if (old)
        await finishOwnership(
          db,
          old,
          old.expired ? "expired" : "revoked",
          u.id,
        );
      const next = await one(
        db,
        "insert into private.ownership_requests(organisation_id,proposer_id,target_id,proposer_revision,target_revision,expires_at) values($1,$2,$3,$4,$5,clock_timestamp()+($6*interval '1 hour')) returning *",
        [
          org,
          u.id,
          v.target_id,
          source.revision,
          target.revision,
          policy.ownershipRequestHours,
        ],
      );
      await emit(
        db,
        "organisation.ownership_requested",
        "organisation",
        org,
        u.id,
        [u.id, v.target_id],
        { ownership_request_id: next.id },
      );
      await audit(db, u.id, "organisation.ownership_requested", org, {
        ownership_request_id: next.id,
      });
      return next;
    });
    res.json({ id: r.id, status: r.status, expires_at: r.expires_at });
  });
  app.post(
    "/api/v1/organisations/:id/ownership/:requestId/:action",
    async (req, res) => {
      const u = user(req),
        org = z.uuid().parse(req.params.id),
        id = z.uuid().parse(req.params.requestId),
        action = z
          .enum(["accept", "decline", "cancel"])
          .parse(req.params.action);
      const v = z
        .object({ password: z.string().min(1).max(256).optional() })
        .strict()
        .parse(req.body);
      const hint = await one(
        pool,
        "select * from private.ownership_requests where id=$1 and organisation_id=$2",
        [id, org],
      );
      ensure(hint, 404, "Handover not found.");
      if (action === "cancel") await currentOwner(pool, org, u.id);
      else ensure(hint.target_id === u.id, 404, "Handover not found.");
      if (action === "accept") {
        ensure(!!v.password, 400, "Confirm your password to accept ownership.");
        await confirmPassword(u, v.password!);
      }
      await transaction(async (db) => {
        await lockOrganisation(db, org);
        const r = await one(
          db,
          "select * from private.ownership_requests where id=$1 and organisation_id=$2 for update",
          [id, org],
        );
        ensure(r, 404, "Handover not found.");
        if (action === "cancel") await currentOwner(db, org, u.id);
        else ensure(r.target_id === u.id, 404, "Handover not found.");
        const status =
          action === "accept"
            ? "accepted"
            : action === "decline"
              ? "declined"
              : "revoked";
        if (r.status === status) return; // Receipt only; never restore later-removed access.
        ensure(r.status === "pending", 409, "This handover has already ended.");
        await finishOwnership(db, r, status, u.id);
      });
      res.json({ ok: true });
    },
  );
}
