import { administratorSession } from "./workspace-session.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
import type { Express } from "express";
import { z } from "zod";
import { user, admin, type User } from "./auth.ts";
import { one, rows, transaction, ensure, type DB } from "./db.ts";
import { uuid } from "./domain.ts";
import { accessibleConversation } from "./conversation-access.ts";
import { emit, audit, admins } from "./events.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";

export const reportEvents = new Set([
  "message.reported",
  "message.report_reviewing",
  "message.report_resolved",
  "message.report_removed",
]);
const intake = z
  .object({
    category: z.enum(["abuse", "privacy", "spam", "safety", "other"]),
    description: z.string().trim().min(10).max(2000),
  })
  .strict();
const decision = z
  .object({
    revision: z.number().int().positive(),
    action: z.enum(["reviewing", "dismissed", "removed"]),
    internal_note: z.string().trim().min(10).max(2000),
  })
  .strict();
const publicReport = (r: any) => ({
  id: r.id,
  category: r.category,
  description: r.description,
  status: r.status,
  revision: r.revision,
  created_at: r.created_at,
  reviewed_at: r.reviewed_at,
  evidence_cleared_at: r.evidence_cleared_at,
});
async function liveActor(db: DB, u: User, staff = false) {
  const p = await one(
    db,
    "select id,is_admin from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended' for share",
    [u.id],
  );
  ensure(
    p && (!staff || (administratorSession(u) && p.is_admin)),
    403,
    "Current account authority required.",
  );
}
async function staffRecipients(db: DB, r: any) {
  return (await admins(db)).filter(
    (id) => id !== r.reporter_id && id !== r.author_id,
  );
}
export async function reportContext(db: DB, e: any, uid: string) {
  if (
    !reportEvents.has(e.event_type) ||
    e.resource_type !== "message_report" ||
    !Number.isInteger(e.metadata?.revision) ||
    !e.recipient_ids.includes(uid)
  )
    return null;
  const r = await one(
    db,
    `select r.*,m.author_id,m.conversation_id,p.account_state,p.verification_status,p.is_admin from private.message_reports r join public.messages m on m.id=r.message_id join public.profiles p on p.id=$2 where r.id=$1`,
    [e.resource_id, uid],
  );
  if (
    !r ||
    r.account_state !== "active" ||
    r.verification_status === "suspended" ||
    r.revision !== e.metadata.revision
  )
    return null;
  if (e.event_type === "message.report_removed")
    return r.status === "removed" && r.author_id === uid
      ? {
          href: `/message-reports?id=${r.id}`,
          body: "One of your messages was removed after moderation review. Sign in to view the outcome. Reporter information is private.",
        }
      : null;
  const required =
    e.event_type === "message.reported"
      ? "open"
      : e.event_type === "message.report_reviewing"
        ? "reviewing"
        : null;
  if (
    required
      ? r.status !== required
      : !["dismissed", "removed"].includes(r.status)
  )
    return null;
  const own = r.reporter_id === uid;
  if (!own && (!r.is_admin || r.author_id === uid)) return null;
  return {
    href: own
      ? `/message-reports?id=${r.id}`
      : `/admin?tab=message_reports&report=${r.id}`,
    body: own
      ? r.status === "open"
        ? "Your message report was received. The review team will assess it."
        : r.status === "reviewing"
          ? "Your message report is being reviewed."
          : "Your message report has a review outcome. Open your private receipt to view it."
      : "A message report needs attention or has a review update. Open the private moderation workspace. Report details are not included in this notification.",
  };
}
export async function submitMessageReport(
  u: User,
  messageId: string,
  input: z.infer<typeof intake>,
) {
  return transaction(async (db) => {
    await liveActor(db, u);
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `message-reports:${u.id}`,
    ]);
    const previous = await one(
      db,
      "select * from private.message_reports where reporter_id=$1 and message_id=$2",
      [u.id, messageId],
    );
    if (previous) {
      ensure(
        previous.category === input.category &&
          previous.description === input.description,
        409,
        "This message already has your report. Open its receipt.",
      );
      return publicReport(previous);
    }
    const m = await one(
      db,
      "select * from public.messages where id=$1 for share",
      [messageId],
    );
    ensure(
      m && m.status === "released" && m.author_id !== u.id,
      404,
      "Message not available for reporting.",
    );
    const c = await one(
      db,
      // Runtime can create/read conversations but cannot change their linkage.
      // Lock the mutable job/membership authority below, without widening that
      // conversation grant just to take a redundant row lock.
      "select * from public.conversations where id=$1",
      [m.conversation_id],
    );
    if (c.job_id) {
      const j = await one(
        db,
        "select organisation_id from public.jobs where id=$1 for share",
        [c.job_id],
      );
      if (j?.organisation_id)
        await rows(
          db,
          "select user_id from public.memberships where organisation_id=$1 and user_id=$2 for share",
          [j.organisation_id, u.id],
        );
    }
    await rows(
      db,
      "select user_id from public.conversation_members where conversation_id=$1 and user_id=$2 for share",
      [c.id, u.id],
    );
    ensure(
      await accessibleConversation(db, c.id, u.id),
      404,
      "Message not available for reporting.",
    );
    const n = await one(
      db,
      "select count(*)::int n from private.message_reports where reporter_id=$1 and created_at>clock_timestamp()-interval '24 hours'",
      [u.id],
    );
    ensure(
      n.n < policy.messageReportsPerDay,
      429,
      "Daily report limit reached. Contact support for urgent assistance.",
    );
    const r = await one(
      db,
      "insert into private.message_reports(message_id,reporter_id,category,description) values($1,$2,$3,$4) returning *",
      [messageId, u.id, input.category, input.description],
    );
    await emit(
      db,
      "message.reported",
      "message_report",
      r.id,
      u.id,
      [u.id, ...(await staffRecipients(db, { ...r, author_id: m.author_id }))],
      { revision: r.revision },
    );
    await audit(db, u.id, "message.report_submitted", r.id);
    return publicReport(r);
  });
}
async function reportRecord(db: DB, id: string, lock = false) {
  return one(
    db,
    `select r.*,m.author_id,m.conversation_id,m.status message_status,m.body,p.account_state author_state from private.message_reports r join public.messages m on m.id=r.message_id join public.profiles p on p.id=m.author_id where r.id=$1 ${lock ? "for update of r,m" : ""}`,
    [id],
  );
}
function disinterested(r: any, u: User) {
  ensure(
    r && r.reporter_id !== u.id && r.author_id !== u.id,
    404,
    "Report not available for independent review.",
  );
}
export async function reviewMessageReport(
  u: User,
  id: string,
  v: z.infer<typeof decision>,
) {
  return transaction(async (db) => {
    await liveActor(db, u, true);
    const r = await reportRecord(db, id, true);
    disinterested(r, u);
    ensure(
      r.revision === v.revision,
      409,
      "This report changed. Refresh before deciding.",
    );
    ensure(
      ["open", "reviewing"].includes(r.status) && r.status !== v.action,
      409,
      "This report cannot make that transition.",
    );
    if (v.action === "removed") {
      ensure(
        r.message_status === "released" && r.author_state === "active",
        409,
        "This message is no longer available for removal. Refresh and review the evidence.",
      );
      await db.query(
        "update public.messages set status='rejected' where id=$1",
        [r.message_id],
      );
    }
    const next = await one(
      db,
      "update private.message_reports set status=$2,revision=revision+1,reviewed_at=clock_timestamp(),reviewed_by=$3 where id=$1 returning *",
      [id, v.action, u.id],
    );
    await db.query(
      "insert into private.message_report_reviews(report_id,revision,action,actor_id,internal_note) values($1,$2,$3,$4,$5)",
      [id, next.revision, v.action, u.id, v.internal_note],
    );
    await emit(
      db,
      v.action === "reviewing"
        ? "message.report_reviewing"
        : "message.report_resolved",
      "message_report",
      id,
      u.id,
      [r.reporter_id, ...(await staffRecipients(db, r))],
      { revision: next.revision },
    );
    if (v.action === "removed")
      await emit(
        db,
        "message.report_removed",
        "message_report",
        id,
        u.id,
        [r.author_id],
        { revision: next.revision },
      );
    await audit(db, u.id, "message.report_reviewed", id, {
      action: v.action,
      revision: next.revision,
    });
    return { id, status: next.status, revision: next.revision };
  });
}
export function messageReportRoutes(app: Express) {
  app.post("/api/v1/messages/:id/report", async (req, res) => {
    res
      .status(201)
      .json(
        await submitMessageReport(
          user(req),
          uuid.parse(req.params.id),
          intake.parse(req.body),
        ),
      );
  });
  app.get("/api/v1/message-reports", async (req, res) => {
    const u = user(req),
      q = z.object({ before: uuid.optional() }).strict().parse(req.query);
    res.json(
      await transaction(async (db) => {
        await liveActor(db, u);
        const items = await rows(
          db,
          `select r.id,case when r.reporter_id=$1 then r.category end category,r.status,r.revision,r.created_at,r.reviewed_at,r.reporter_id=$1 as mine from private.message_reports r join public.messages m on m.id=r.message_id where (r.reporter_id=$1 or (m.author_id=$1 and r.status='removed')) and ($2::uuid is null or r.id<$2) order by r.id desc limit 26`,
          [u.id, q.before ?? null],
        );
        return {
          items: items.slice(0, 25),
          next_cursor: items.length > 25 ? items[24].id : null,
        };
      }),
    );
  });
  app.get("/api/v1/message-reports/:id", async (req, res) => {
    const u = user(req),
      id = uuid.parse(req.params.id);
    res.json(
      await transaction(async (db) => {
        await liveActor(db, u);
        const r = await reportRecord(db, id);
        ensure(
          r &&
            (r.reporter_id === u.id ||
              (r.author_id === u.id && r.status === "removed")),
          404,
          "Report not found.",
        );
        if (r.reporter_id !== u.id)
          return {
            id: r.id,
            status: "removed",
            mine: false,
            reviewed_at: r.reviewed_at,
            outcome:
              "Your message was removed following moderation review. Contact support if you need help.",
          };
        return {
          ...publicReport(r),
          mine: true,
          outcome:
            r.status === "dismissed"
              ? "Review complete. No message removal was required."
              : r.status === "removed"
                ? "Review complete. The reported message was removed."
                : null,
        };
      }),
    );
  });
  app.get("/api/v1/admin/message-reports", async (req, res) => {
    const u = admin(req),
      q = z
        .object({
          before: uuid.optional(),
          status: z
            .enum([
              "attention",
              "all",
              "open",
              "reviewing",
              "dismissed",
              "removed",
            ])
            .default("attention"),
        })
        .strict()
        .parse(req.query);
    const result = await transaction(async (db) => {
      await liveActor(db, u, true);
      const items = await rows(
        db,
        `select r.id,r.category,r.status,r.revision,r.created_at,r.reviewed_at,r.evidence_cleared_at from private.message_reports r join public.messages m on m.id=r.message_id where r.reporter_id<>$1 and m.author_id<>$1 and ($2='all' or ($2='attention' and r.status in('open','reviewing')) or r.status=$2) and ($3::uuid is null or r.id<$3) order by r.id desc limit 26`,
        [u.id, q.status, q.before ?? null],
      );
      return {
        items: items.slice(0, 25),
        next_cursor: items.length > 25 ? items[24].id : null,
      };
    });
    await auditStaffRead(
      u,
      req.authSessionId,
      "admin_message_queue",
      null,
      "admin",
    );
    res.json(result);
  });
  app.get("/api/v1/admin/message-reports/:id", async (req, res) => {
    const u = admin(req),
      id = uuid.parse(req.params.id);
    const result = await transaction(async (db) => {
      await liveActor(db, u, true);
      const r = await reportRecord(db, id);
      disinterested(r, u);
      return {
        ...publicReport(r),
        message:
          r.author_state === "active"
            ? { body: r.body, status: r.message_status }
            : null,
        reviews: await rows(
          db,
          "select revision,action,internal_note,created_at from private.message_report_reviews where report_id=$1 order by revision",
          [id],
        ),
      };
    });
    await auditStaffRead(
      u,
      req.authSessionId,
      "admin_message_evidence",
      id,
      "admin",
    );
    res.json(result);
  });
  app.post("/api/v1/admin/message-reports/:id/review", async (req, res) => {
    res.json(
      await reviewMessageReport(
        admin(req),
        uuid.parse(req.params.id),
        decision.parse(req.body),
      ),
    );
  });
}
