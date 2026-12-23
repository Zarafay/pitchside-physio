import type { Express } from "express";
import { z } from "zod";
import { user } from "./auth.ts";
import {
  pool,
  one,
  rows,
  ensure,
  transaction,
  type DB,
  AppError,
} from "./db.ts";
import { getJob, manages, jobManagers, uuid } from "./domain.ts";
import { emit, audit } from "./events.ts";
import {
  organisationMember,
  payerReady,
  pendingPayerRequestValid,
} from "./payer-context.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";

async function closeRequest(
  db: DB,
  r: any,
  j: any,
  status: string,
  actor: string | null,
) {
  await db.query(
    "update private.payer_requests set status=$2,responded_at=now() where id=$1",
    [r.id, status],
  );
  const event =
    status === "expired"
      ? "organisation.payer_expired"
      : status === "declined"
        ? "organisation.payer_declined"
        : "organisation.payer_cancelled";
  await emit(
    db,
    event,
    "job",
    j.id,
    actor,
    [r.proposed_payer_id, ...(await jobManagers(db, j))],
    { request_id: r.id },
  );
  if (actor) await audit(db, actor, event, j.id, { request_id: r.id });
}
export async function expirePayerRequests() {
  // Each request gets its own transaction; no long-lived multi-organisation lock.
  const pending = await rows(
    pool,
    `select r.id,r.job_id from private.payer_requests r join public.jobs j on j.id=r.job_id
     where r.status='pending' and (r.expires_at<=clock_timestamp() or j.arrival_at<=clock_timestamp()
       or j.status<>'open' or j.removed_at is not null or j.version<>r.job_version
       or not exists(select 1 from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=j.organisation_id and m.user_id=r.proposer_id and m.role in ('owner','manager') and p.verification_status<>'suspended')
       or not exists(select 1 from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=j.organisation_id and m.user_id=r.proposed_payer_id and p.verification_status<>'suspended'))
     order by r.expires_at,r.id limit 100`,
  );
  for (const hint of pending)
    await transaction(async (db) => {
      let j;
      try {
        j = await getJob(db, hint.job_id, true);
      } catch (e) {
        if (e instanceof AppError && e.status === 404) return;
        throw e;
      }
      const r = await one(
        db,
        "select *,expires_at<=clock_timestamp() as expired from private.payer_requests where id=$1 for update",
        [hint.id],
      );
      if (!r || r.status !== "pending") return;
      if (!(await pendingPayerRequestValid(db, r, j)))
        await closeRequest(db, r, j, r.expired ? "expired" : "cancelled", null);
    });
}
export function payerRoutes(app: Express) {
  app.get("/api/v1/jobs/:id/payer", async (req, res) => {
    const u = user(req),
      j = await getJob(pool, String(req.params.id));
    ensure(
      await manages(pool, u, j),
      403,
      "Only current cover managers can review payer assignments.",
    );
    const members = j.organisation_id
      ? await rows(
          pool,
          "select m.user_id,m.role,p.full_name from public.memberships m join public.profiles p on p.id=m.user_id where m.organisation_id=$1 and p.verification_status<>'suspended' order by p.full_name,m.user_id",
          [j.organisation_id],
        )
      : [];
    res.json({
      current_payer_id: j.payer_id,
      current_payer_name: (
        await one(pool, "select full_name from public.profiles where id=$1", [
          j.payer_id,
        ])
      )?.full_name,
      ready: await payerReady(pool, j),
      members,
      can_propose: !!(
        j.organisation_id &&
        j.status === "open" &&
        !j.removed_at &&
        j.cover_type === "fixture" &&
        (await organisationMember(pool, j.organisation_id, u.id, true))
      ),
      requests: await rows(
        pool,
        "select r.id,r.proposed_payer_id,p.full_name,r.status,r.job_version,r.expires_at,r.created_at from private.payer_requests r join public.profiles p on p.id=r.proposed_payer_id where r.job_id=$1 order by r.created_at desc,r.id desc limit 10",
        [j.id],
      ),
      job_version: j.version,
    });
  });
  app.post("/api/v1/jobs/:id/payer-requests", async (req, res) => {
    const u = user(req),
      v = z
        .object({ payer_id: uuid, job_version: z.number().int().positive() })
        .strict()
        .parse(req.body);
    const result = await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id), true);
      ensure(
        j.organisation_id &&
          (await organisationMember(db, j.organisation_id, u.id, true)),
        403,
        "A current organisation owner or manager must propose the payer.",
      );
      ensure(
        j.cover_type === "fixture" &&
          j.status === "open" &&
          !j.removed_at &&
          new Date(j.arrival_at) > new Date(),
        409,
        "Assign the payer before selecting a quote for a future fixture.",
      );
      ensure(
        j.version === v.job_version,
        409,
        "The fixture changed. Review it before proposing a payer.",
      );
      ensure(
        await organisationMember(db, j.organisation_id, v.payer_id),
        403,
        "Choose a current, active member of this organisation.",
      );
      const old = await one(
        db,
        "select * from private.payer_requests where job_id=$1 and status='pending' for update",
        [j.id],
      );
      if (
        old &&
        old.proposed_payer_id === v.payer_id &&
        (await pendingPayerRequestValid(db, old, j))
      )
        return old;
      if (old) await closeRequest(db, old, j, "superseded", u.id);
      const r = await one(
        db,
        "insert into private.payer_requests(job_id,proposer_id,proposed_payer_id,previous_payer_id,job_version,expires_at) values($1,$2,$3,$4,$5,least(clock_timestamp()+($6*interval '1 hour'),$7::timestamptz)) returning id,status,expires_at",
        [
          j.id,
          u.id,
          v.payer_id,
          j.payer_id,
          j.version,
          policy.payerRequestHours,
          j.arrival_at,
        ],
      );
      await emit(
        db,
        "organisation.payer_requested",
        "job",
        j.id,
        u.id,
        [v.payer_id, ...(await jobManagers(db, j))],
        { request_id: r.id },
      );
      await audit(db, u.id, "organisation.payer_requested", j.id, {
        request_id: r.id,
        payer_id: v.payer_id,
        job_version: j.version,
      });
      return r;
    });
    res.status(201).json({
      id: result.id,
      status: result.status,
      expires_at: result.expires_at,
    });
  });
  app.get("/api/v1/payer-requests", async (req, res) => {
    const u = user(req);
    const result = await rows(
      pool,
      `select r.id,r.job_id,r.status,r.job_version,r.expires_at,r.created_at,j.title,j.sport,j.county,j.venue,j.starts_at,j.ends_at,j.end_estimated,j.arrival_at,j.budget,j.version current_job_version,j.status job_status,o.name organisation_name
      from private.payer_requests r join public.jobs j on j.id=r.job_id join public.organisations o on o.id=j.organisation_id
      join public.memberships m on m.organisation_id=o.id and m.user_id=$1
      where r.proposed_payer_id=$1 order by r.created_at desc,r.id desc limit 50`,
      [u.id],
    );
    for (const r of result) {
      const raw = await one(
        pool,
        "select * from private.payer_requests where id=$1",
        [r.id],
      );
      const j = await getJob(pool, r.job_id);
      r.can_respond = await pendingPayerRequestValid(pool, raw, j);
      r.current_assignment =
        r.status === "accepted" &&
        j.payer_id === u.id &&
        j.version === r.job_version;
    }
    res.json(result);
  });
  app.post("/api/v1/payer-requests/:id/respond", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          accept: z.boolean(),
          job_version: z.number().int().positive(),
        })
        .strict()
        .parse(req.body);
    await transaction(async (db) => {
      const hint = await one(
        db,
        "select job_id from private.payer_requests where id=$1 and proposed_payer_id=$2",
        [uuid.parse(req.params.id), u.id],
      );
      ensure(hint, 404, "Payment responsibility request not found.");
      const j = await getJob(db, hint.job_id, true),
        r = await one(
          db,
          "select * from private.payer_requests where id=$1 for update",
          [req.params.id],
        );
      ensure(
        await organisationMember(db, j.organisation_id, u.id),
        403,
        "Current organisation membership is required.",
      );
      ensure(
        r.job_version === v.job_version,
        409,
        "Review the requested fixture version before responding.",
      );
      if (r.status === (v.accept ? "accepted" : "declined")) return;
      ensure(
        r.job_version === v.job_version &&
          (await pendingPayerRequestValid(db, r, j)),
        409,
        "This request expired or the fixture or organisation permissions changed. Ask a manager for a new request.",
      );
      if (!v.accept) {
        await closeRequest(db, r, j, "declined", u.id);
        return;
      }
      await db.query(
        "update private.payer_requests set status='accepted',responded_at=now() where id=$1",
        [r.id],
      );
      await db.query("update public.jobs set payer_id=$2 where id=$1", [
        j.id,
        u.id,
      ]);
      await emit(
        db,
        "organisation.payer_changed",
        "job",
        j.id,
        u.id,
        [u.id, ...(await jobManagers(db, j))],
        { request_id: r.id },
      );
      await audit(db, u.id, "organisation.payer_changed", j.id, {
        request_id: r.id,
        previous_payer_id: r.previous_payer_id,
        payer_id: u.id,
        job_version: j.version,
      });
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/payer-requests/:id/cancel", async (req, res) => {
    const u = user(req);
    z.object({}).strict().parse(req.body);
    await transaction(async (db) => {
      const hint = await one(
        db,
        "select job_id from private.payer_requests where id=$1",
        [uuid.parse(req.params.id)],
      );
      ensure(hint, 404, "Request not found.");
      const j = await getJob(db, hint.job_id, true);
      ensure(
        j.organisation_id &&
          (await organisationMember(db, j.organisation_id, u.id, true)),
        403,
        "Current organisation manager access required.",
      );
      const r = await one(
        db,
        "select * from private.payer_requests where id=$1 for update",
        [req.params.id],
      );
      if (r.status === "cancelled") return;
      ensure(
        r.status === "pending",
        409,
        "Only a pending request can be cancelled.",
      );
      await closeRequest(db, r, j, "cancelled", u.id);
    });
    res.json({ ok: true });
  });
}
