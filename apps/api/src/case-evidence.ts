import { administratorSession } from "./workspace-session.ts";
import type { Express } from "express";
import { z } from "zod";
import { admin, user, type User } from "./auth.ts";
import { pool, one, rows, transaction, ensure, type DB } from "./db.ts";
import { booking, parties, uuid } from "./domain.ts";
import { emit, audit, admins } from "./events.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { caseFilesView } from "./case-files.ts";

export const caseEvidenceEvents = new Set([
  "dispute.evidence_requested",
  "dispute.evidence_received",
  "dispute.evidence_withdrawn",
  "dispute.deadline_reminder",
]);
const version = z.number().int().positive();
export async function caseAccess(
  db: DB,
  id: string,
  actor: User,
  lock = false,
) {
  const hint = await one(
    db,
    "select booking_id from public.cases where id=$1",
    [id],
  );
  ensure(hint?.booking_id, 404, "Booking case not found.");
  const b = await booking(db, hint.booking_id, actor, lock);
  const c = await one(
    db,
    `select * from public.cases where id=$1${lock ? " for update" : ""}`,
    [id],
  );
  ensure(c, 404, "Case not found.");
  return { b, c };
}
async function eligibleRespondent(db: DB, b: any, id: string) {
  if (!(await parties(db, b)).includes(id)) return false;
  return !!(await one(
    db,
    "select 1 from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended'",
    [id],
  ));
}
export async function activeRespondent(db: DB, b: any, id: string) {
  // Shares the profile lock with closure before any fresh evidence is written.
  const p = await one(
    db,
    "select account_state,verification_status from public.profiles where id=$1 for share",
    [id],
  );
  if (![b.requester_id, b.practitioner_id, b.payer_id].includes(id)) {
    const membership = await one(
      db,
      "select role from public.memberships where organisation_id=$1 and user_id=$2 for share",
      [b.organisation_id, id],
    );
    ensure(
      membership && ["owner", "manager"].includes(membership.role),
      409,
      "The respondent no longer has booking management access.",
    );
  }
  ensure(
    p?.account_state === "active" &&
      p.verification_status !== "suspended" &&
      (await eligibleRespondent(db, b, id)),
    409,
    "The respondent is no longer an active booking participant.",
  );
}
async function bumpCase(db: DB, id: string) {
  return one(
    db,
    "update public.cases set review_version=review_version+1,status='reviewing' where id=$1 returning review_version",
    [id],
  );
}
export async function caseEvidenceView(
  db: DB,
  id: string,
  actor: User,
  page = 1,
  filePage = 1,
) {
  const { b, c } = await caseAccess(db, id, actor);
  const staff = administratorSession(actor);
  const requests = await rows(
    db,
    `select id,case_id,question,response,status,revision,due_at,created_at,responded_at,withdrawn_at,
    (respondent_id=$2) is_respondent,
    case when $3 then respondent_id else null end respondent_id,
    case when $3 then (select full_name from public.profiles where id=respondent_id) else null end respondent_name
    from private.case_evidence_requests where case_id=$1 and ($3 or respondent_id=$2)
    order by created_at desc,id desc limit 21 offset $4`,
    [id, actor.id, staff, (page - 1) * 20],
  );
  return {
    case_id: id,
    case_status: c.status,
    review_version: c.review_version,
    is_admin: staff,
    can_respond:
      c.status !== "resolved" && (await eligibleRespondent(db, b, actor.id)),
    requests: requests.slice(0, 20),
    page,
    has_more: requests.length > 20,
    respondents:
      staff && c.status !== "resolved"
        ? await rows(
            db,
            "select id,full_name from public.profiles where id=any($1::uuid[]) and account_state='active' and verification_status<>'suspended' order by full_name,id",
            [await parties(db, b)],
          )
        : [],
    response_hours: policy.caseEvidenceResponseHours,
    supporting_files: await caseFilesView(db, id, actor, filePage),
  };
}
export function caseEvidenceRoutes(app: Express) {
  app.get("/api/v1/cases/:id/evidence", async (req, res) => {
    const actor = user(req),
      id = uuid.parse(req.params.id),
      page = z.coerce
        .number()
        .int()
        .min(1)
        .max(10000)
        .parse(req.query.page || 1);
    const filePage = z.coerce
      .number()
      .int()
      .min(1)
      .max(10000)
      .parse(req.query.file_page || 1);
    res.json(
      await transaction(async (db) => {
        // Written responses, file scans and the decision version must describe
        // one snapshot, even when a worker finishes during this request.
        await db.query(
          "set transaction isolation level repeatable read read only",
        );
        return caseEvidenceView(db, id, actor, page, filePage);
      }),
    );
  });
  app.post("/api/v1/admin/cases/:id/evidence", async (req, res) => {
    const actor = admin(req),
      id = uuid.parse(req.params.id),
      v = z
        .object({
          respondent_id: uuid,
          request_key: uuid,
          review_version: version,
          question: z.string().trim().min(10).max(4000),
        })
        .strict()
        .parse(req.body);
    const result = await transaction(async (db) => {
      const { b, c } = await caseAccess(db, id, actor, true);
      const existing = await one(
        db,
        "select * from private.case_evidence_requests where case_id=$1 and request_key=$2",
        [id, v.request_key],
      );
      if (existing) {
        ensure(
          existing.requested_by === actor.id &&
            existing.respondent_id === v.respondent_id &&
            existing.question === v.question,
          409,
          "This request key was already used for different information.",
        );
        return { id: existing.id, review_version: c.review_version };
      }
      ensure(
        c.status !== "resolved" && b.status === "disputed",
        409,
        "This booking case is no longer under review.",
      );
      ensure(
        c.review_version === v.review_version,
        409,
        "The case changed. Refresh before requesting information.",
      );
      await activeRespondent(db, b, v.respondent_id);
      ensure(
        !(await one(
          db,
          "select 1 from private.case_evidence_requests where case_id=$1 and respondent_id=$2 and status='awaiting'",
          [id, v.respondent_id],
        )),
        409,
        "This participant already has an outstanding request.",
      );
      const request = await one(
        db,
        `insert into private.case_evidence_requests(case_id,respondent_id,requested_by,request_key,question,due_at,policy_version)
        values($1,$2,$3,$4,$5,clock_timestamp()+($6*interval '1 hour'),$7) returning id,revision`,
        [
          id,
          v.respondent_id,
          actor.id,
          v.request_key,
          v.question,
          policy.caseEvidenceResponseHours,
          policy.caseEvidencePolicyVersion,
        ],
      );
      const updated = await bumpCase(db, id);
      await emit(
        db,
        "dispute.evidence_requested",
        "case",
        id,
        actor.id,
        [v.respondent_id],
        { request_id: request.id, request_revision: request.revision },
      );
      await audit(db, actor.id, "case.evidence_requested", id, {
        request_id: request.id,
        respondent_id: v.respondent_id,
      });
      return { id: request.id, review_version: updated.review_version };
    });
    res.json(result);
  });
  app.post("/api/v1/cases/:id/evidence/:requestId/reply", async (req, res) => {
    const actor = user(req),
      id = uuid.parse(req.params.id),
      requestId = uuid.parse(req.params.requestId),
      v = z
        .object({
          revision: version,
          response: z.string().trim().min(10).max(8000),
        })
        .strict()
        .parse(req.body);
    res.json(
      await transaction(async (db) => {
        const { b, c } = await caseAccess(db, id, actor, true);
        const r = await one(
          db,
          "select * from private.case_evidence_requests where id=$1 and case_id=$2 for update",
          [requestId, id],
        );
        ensure(
          r && r.respondent_id === actor.id,
          404,
          "Information request not found.",
        );
        await activeRespondent(db, b, actor.id);
        if (r.status === "answered" && r.response === v.response)
          return { ok: true };
        ensure(
          c.status !== "resolved" &&
            b.status === "disputed" &&
            r.status === "awaiting" &&
            r.revision === v.revision,
          409,
          "This request changed. Refresh before replying.",
        );
        const updated = await one(
          db,
          "update private.case_evidence_requests set response=$2,status='answered',responded_at=clock_timestamp(),revision=revision+1 where id=$1 returning revision",
          [r.id, v.response],
        );
        await bumpCase(db, id);
        await emit(
          db,
          "dispute.evidence_received",
          "case",
          id,
          actor.id,
          [actor.id, ...(await admins(db))],
          { request_id: r.id, request_revision: updated.revision },
        );
        await audit(db, actor.id, "case.evidence_received", id, {
          request_id: r.id,
        });
        return { ok: true };
      }),
    );
  });
  app.post(
    "/api/v1/admin/cases/:id/evidence/:requestId/withdraw",
    async (req, res) => {
      const actor = admin(req),
        id = uuid.parse(req.params.id),
        requestId = uuid.parse(req.params.requestId),
        v = z
          .object({ revision: version, review_version: version })
          .strict()
          .parse(req.body);
      res.json(
        await transaction(async (db) => {
          const { c } = await caseAccess(db, id, actor, true);
          const r = await one(
            db,
            "select * from private.case_evidence_requests where id=$1 and case_id=$2 for update",
            [requestId, id],
          );
          ensure(r, 404, "Information request not found.");
          if (r.status === "withdrawn") return { ok: true };
          ensure(
            c.status !== "resolved" &&
              c.review_version === v.review_version &&
              r.status === "awaiting" &&
              r.revision === v.revision,
            409,
            "This request changed. Refresh before withdrawing it.",
          );
          await db.query(
            "update private.case_evidence_requests set status='withdrawn',withdrawn_at=clock_timestamp(),revision=revision+1 where id=$1",
            [r.id],
          );
          await bumpCase(db, id);
          await emit(
            db,
            "dispute.evidence_withdrawn",
            "case",
            id,
            actor.id,
            [r.respondent_id, ...(await admins(db))],
            { request_id: r.id, request_revision: r.revision + 1 },
          );
          await audit(db, actor.id, "case.evidence_withdrawn", id, {
            request_id: r.id,
          });
          return { ok: true };
        }),
      );
    },
  );
}
export function evidenceDeadlinePhase(due: any, now: any) {
  const remaining = new Date(due).getTime() - new Date(now).getTime();
  return remaining <= 0
    ? "overdue"
    : remaining <= policy.caseEvidenceReminderHours * 3600000
      ? "due_soon"
      : null;
}
export async function caseEvidenceContext(
  db: DB,
  event: any,
  recipient: string,
) {
  if (
    !caseEvidenceEvents.has(event.event_type) ||
    !uuid.safeParse(event.metadata?.request_id).success ||
    !Number.isInteger(event.metadata?.request_revision) ||
    !event.recipient_ids?.includes(recipient)
  )
    return null;
  const r = await one(
    db,
    `select r.*,c.status case_status,c.booking_id,clock_timestamp() db_now from private.case_evidence_requests r join public.cases c on c.id=r.case_id where r.id=$1 and r.case_id=$2`,
    [event.metadata.request_id, event.resource_id],
  );
  if (
    !r ||
    r.case_status === "resolved" ||
    r.revision !== event.metadata.request_revision
  )
    return null;
  const p = await one(
    db,
    "select is_admin,account_state,verification_status from public.profiles where id=$1",
    [recipient],
  );
  if (
    !p ||
    p.account_state !== "active" ||
    p.verification_status === "suspended"
  )
    return null;
  const b = await one(db, "select * from public.bookings where id=$1", [
    r.booking_id,
  ]);
  if (
    !b ||
    b.status !== "disputed" ||
    !(await eligibleRespondent(db, b, r.respondent_id))
  )
    return null;
  const respondent = recipient === r.respondent_id;
  if (event.event_type === "dispute.evidence_requested") {
    if (!respondent || r.status !== "awaiting") return null;
  } else if (event.event_type === "dispute.evidence_received") {
    if (r.status !== "answered" || (!respondent && !p.is_admin)) return null;
  } else if (event.event_type === "dispute.evidence_withdrawn") {
    if (r.status !== "withdrawn" || (!respondent && !p.is_admin)) return null;
  } else if (
    r.status !== "awaiting" ||
    (!respondent && !p.is_admin) ||
    evidenceDeadlinePhase(r.due_at, r.db_now) !== event.metadata.deadline_phase
  )
    return null;
  return {
    href: `/bookings/${r.booking_id}`,
    body:
      event.event_type === "dispute.evidence_requested"
        ? "Support needs information from you for a booking review. Open the booking to read the private request and response deadline."
        : event.event_type === "dispute.evidence_received"
          ? respondent
            ? "Your private response has been received for support review. It does not decide the case or change payment."
            : "A booking participant has responded to a private information request. Open the booking to review the case before deciding."
          : event.event_type === "dispute.evidence_withdrawn"
            ? "Support withdrew an information request for a booking review. No reply to that request is needed. Open the booking for its current case status; payment is unchanged."
            : event.metadata.deadline_phase === "overdue"
              ? "A booking review response deadline has passed. Open the booking for the private request. A late reply is still possible while the request remains open; payment is unchanged."
              : "A booking review response is due soon. Open the booking for the private request and deadline. Payment is unchanged.",
  };
}
export async function scheduleCaseEvidence(db: DB) {
  const requests = await rows(
    db,
    `select r.*,c.booking_id,clock_timestamp() db_now from private.case_evidence_requests r join public.cases c on c.id=r.case_id
    join public.bookings b on b.id=c.booking_id join public.jobs j on j.id=b.job_id join public.profiles p on p.id=r.respondent_id
    where r.status='awaiting' and c.status<>'resolved' and b.status='disputed'
    and p.account_state='active' and p.verification_status<>'suspended'
    and (r.respondent_id in(b.requester_id,b.practitioner_id,b.payer_id) or exists(select 1 from public.memberships m where m.organisation_id=j.organisation_id and m.user_id=r.respondent_id and m.role in('owner','manager')))
    and r.due_at<=clock_timestamp()+($1*interval '1 hour')
    and not exists(select 1 from private.case_evidence_reminders d where d.request_id=r.id and d.revision=r.revision and d.phase=case when r.due_at<=clock_timestamp() then 'overdue' else 'due_soon' end)
    order by r.due_at,r.id limit 100 for update of c skip locked`,
    [policy.caseEvidenceReminderHours],
  );
  for (const r of requests) {
    const phase = evidenceDeadlinePhase(r.due_at, r.db_now);
    const b = await one(db, "select * from public.bookings where id=$1", [
      r.booking_id,
    ]);
    if (
      !phase ||
      !b ||
      b.status !== "disputed" ||
      !(await eligibleRespondent(db, b, r.respondent_id))
    )
      continue;
    const receipt = await one(
      db,
      "insert into private.case_evidence_reminders(request_id,revision,phase) values($1,$2,$3) on conflict do nothing returning request_id",
      [r.id, r.revision, phase],
    );
    if (!receipt) continue;
    await emit(
      db,
      "dispute.deadline_reminder",
      "case",
      r.case_id,
      null,
      [r.respondent_id, ...(await admins(db))],
      { request_id: r.id, request_revision: r.revision, deadline_phase: phase },
    );
  }
}
