import { auditStaffRead } from "./staff-read-audit.ts";
import { enqueueGuestUpdate } from "./guest-support-updates.ts";
import {
  startSupportResponse,
  changeSupportResponseState,
} from "./support-response.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { user, supportStaff, type User } from "./auth.ts";
import { one, rows, ensure, pool, transaction, type DB } from "./db.ts";
import { emit, audit, admins } from "./events.ts";
import { accessibleConversation } from "./conversation-access.ts";
import { releaseMessage } from "./domain.ts";
import { readAdminPage } from "./admin-page.ts";
import {
  supportStatuses,
  supportPolicyVersion,
  supportStatusLabels,
  supportCaseFilters,
} from "@pitchside/contracts/support";

export const supportCaseEvents = new Set([
  "support.case_assigned",
  "support.case_status_changed",
]);
export const supportCommand = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("assign"),
      expected_version: z.number().int().positive().max(2147483646),
      assigned_to: z.uuid(),
      reason: z.string().trim().min(10).max(2000),
    })
    .strict(),
  z
    .object({
      action: z.literal("status"),
      expected_version: z.number().int().positive().max(2147483646),
      status: z.enum(supportStatuses),
      reason: z.string().trim().min(10).max(2000),
    })
    .strict(),
]);
// Full-admin callers (such as email recovery) must not inherit delegated support access.
export async function currentAdmin(db: DB, u: User) {
  ensure(
    u.is_admin && u.mfa_verified,
    403,
    "Administrator authenticator verification required.",
  );
  ensure(
    await one(
      db,
      "select 1 from public.profiles where id=$1 and is_admin and account_state='active' and verification_status<>'suspended'",
      [u.id],
    ),
    403,
    "Administrator access changed.",
  );
}
export async function currentSupportStaff(db: DB, u: User) {
  ensure(
    (u.is_admin || u.staff_permissions?.includes("support")) && u.mfa_verified,
    403,
    "Administrator authenticator verification required.",
  );
  ensure(
    await one(
      db,
      "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'support')",
      [u.id],
    ),
    403,
    "Administrator access changed.",
  );
}
export async function createContactCase(db: DB, id: string) {
  await db.query(
    "insert into private.support_cases(id,contact_id) values($1,$1)",
    [id],
  );
  await startSupportResponse(db, id);
}
export async function openAccountSupport(
  db: DB,
  u: User,
  body: string,
  requestId: string,
) {
  ensure(
    await one(
      db,
      "select 1 from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended' for share",
      [u.id],
    ),
    403,
    "Account access changed.",
  );
  const hash = createHash("sha256").update(body).digest("hex");
  await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
    `support-intake:${requestId}`,
  ]);
  const prior = await one(
    db,
    "select * from private.support_cases where intake_request_id=$1",
    [requestId],
  );
  if (prior) {
    ensure(
      prior.requester_id === u.id && prior.intake_hash === hash,
      409,
      "This enquiry changed. Start a new enquiry.",
    );
    return { id: prior.conversation_id, case_id: prior.id };
  }
  const c = await one(
    db,
    "insert into public.conversations(kind) values('support') returning id",
  );
  const staff = await admins(db, "support");
  for (const uid of [...new Set([u.id, ...staff])])
    await db.query(
      "insert into public.conversation_members(conversation_id,user_id,access_kind) values($1,$2,$3)",
      [c.id, uid, uid === u.id ? "participant" : "support_staff"],
    );
  await db.query(
    "insert into private.support_cases(id,conversation_id,requester_id,intake_request_id,intake_hash) values($1,$1,$2,$3,$4)",
    [c.id, u.id, requestId, hash],
  );
  await startSupportResponse(db, c.id);
  const m = await one(
    db,
    "insert into public.messages(conversation_id,author_id,client_message_id,body) values($1,$2,$3,$4) returning *",
    [c.id, u.id, randomUUID(), body],
  );
  await releaseMessage(db, m, u.id);
  await emit(db, "support.enquiry_received", "conversation", c.id, u.id, [
    u.id,
  ]);
  return { id: c.id, case_id: c.id };
}
export async function readSupportCase(db: DB, id: string, u: User) {
  const c = await one(db, "select * from private.support_cases where id=$1", [
    id,
  ]);
  ensure(c, 404, "Support case not found.");
  const p = await one(
    db,
    "select private.has_staff_permission(id,'support') is_admin from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended'",
    [u.id],
  );
  ensure(p, 403, "Account access changed.");
  const isAdmin = !!(
    p.is_admin &&
    (u.is_admin || u.staff_permissions?.includes("support")) &&
    u.mfa_verified
  );
  const conversation = c.conversation_id
    ? await accessibleConversation(db, c.conversation_id, u.id)
    : null;
  ensure(
    isAdmin || (c.requester_id === u.id && conversation),
    404,
    "Support case not found.",
  );
  const common = {
    id: c.id,
    status: c.status,
    version: c.version,
    created_at: c.created_at,
    updated_at: c.updated_at,
    conversation_id: c.conversation_id,
    can_open_conversation: !!conversation,
    source: c.contact_id ? "guest" : "account",
    can_manage: isAdmin,
    response_due_at: c.response_due_at,
    response_paused: c.response_paused_seconds !== null,
    response_policy_version: c.response_policy_version,
    response_hours: c.response_hours,
    response_phase: c.response_phase,
  };
  if (!isAdmin) return common;
  return {
    ...common,
    assigned_to: c.assigned_to,
    assignee: c.assigned_to
      ? await one(
          db,
          `select id,full_name,
          private.has_staff_permission(id,'support') available
          from public.profiles where id=$1`,
          [c.assigned_to],
        )
      : null,
    contact: c.contact_id
      ? await one(
          db,
          "select name,email,topic,message,(select max(verified_at) from private.guest_support_challenges g where g.contact_id=c.id and g.revoked_at is null) email_verified_at from private.support_contacts c where id=$1",
          [c.contact_id],
        )
      : null,
  };
}
export async function changeSupportCase(
  db: DB,
  id: string,
  u: User,
  input: unknown,
) {
  const v = supportCommand.parse(input);
  const hint = await one(
    db,
    "select conversation_id from private.support_cases where id=$1",
    [id],
  );
  ensure(hint, 404, "Support case not found.");
  // Match chat writes: conversation before case before profile locks.
  if (hint.conversation_id)
    await one(
      db,
      "select id from public.conversations where id=$1 for update",
      [hint.conversation_id],
    );
  const c = await one(
    db,
    "select * from private.support_cases where id=$1 for update",
    [id],
  );
  await rows(
    db,
    "select id from public.profiles where id=any($1::uuid[]) order by id for share",
    [[u.id, ...(v.action === "assign" ? [v.assigned_to] : [])]],
  );
  await currentSupportStaff(db, u);
  const prior = await one(
    db,
    "select * from private.support_case_transitions where case_id=$1 and from_version=$2",
    [id, v.expected_version],
  );
  if (prior) {
    ensure(
      prior.actor_id === u.id &&
        prior.action === v.action &&
        prior.reason === v.reason &&
        (v.action === "assign"
          ? prior.assigned_to === v.assigned_to
          : prior.status === v.status),
      409,
      "This case changed. Refresh before saving.",
    );
    return { case: await readSupportCase(db, id, u), replayed: true };
  }
  ensure(
    c.version === v.expected_version,
    409,
    "This case changed. Refresh before saving.",
  );
  if (v.action === "assign") {
    ensure(
      c.status !== "resolved",
      409,
      "Reopen the case before assigning it.",
    );
    ensure(
      v.assigned_to !== c.assigned_to,
      409,
      "This team member already owns the case.",
    );
    ensure(
      await one(
        db,
        "select 1 from public.profiles where id=$1 and private.has_staff_permission(id,'support')",
        [v.assigned_to],
      ),
      409,
      "Choose an active support team member.",
    );
    if (c.conversation_id)
      await db.query(
        "insert into public.conversation_members(conversation_id,user_id,access_kind) values($1,$2,'support_staff') on conflict do nothing",
        [c.conversation_id, v.assigned_to],
      );
  } else {
    ensure(v.status !== c.status, 409, "This case already has that status.");
    ensure(
      c.status !== "resolved" || v.status === "open",
      409,
      "Reopen the case before changing its status.",
    );
    ensure(
      v.status !== "waiting_on_requester" ||
        c.requester_id ||
        (await one(
          db,
          `select 1 from private.guest_support_preferences p join private.guest_support_challenges q on q.id=p.proof_id and q.contact_id=p.contact_id where p.contact_id=$1 and q.verified_at is not null and q.revoked_at is null`,
          [c.contact_id],
        )),
      409,
      "Guest reply verification is required before requesting a reply.",
    );
  }
  await commitSupportTransition(db, c, u.id, v);
  return { case: await readSupportCase(db, id, u), replayed: false };
}
// Internal callers must already hold the conversation/case and validate the actor.
export async function commitSupportTransition(
  db: DB,
  c: any,
  actor: string | null,
  v:
    | { action: "assign"; assigned_to: string; reason: string }
    | { action: "status"; status: string; reason: string },
  guestMessageId: string | null = null,
) {
  const id = c.id;
  const next = await one(
    db,
    "update private.support_cases set assigned_to=$2,status=$3,version=version+1,updated_at=clock_timestamp() where id=$1 returning *",
    [
      id,
      v.action === "assign" ? v.assigned_to : c.assigned_to,
      v.action === "status" ? v.status : c.status,
    ],
  );
  if (v.action === "status")
    await changeSupportResponseState(db, c, next.status);
  const recipients =
    v.action === "assign"
      ? [v.assigned_to]
      : [
          ...(next.requester_id ? [next.requester_id] : []),
          ...(await admins(db, "support")),
        ];
  const eventType =
    v.action === "assign"
      ? "support.case_assigned"
      : "support.case_status_changed";
  await emit(db, eventType, "support_case", id, actor, recipients, {
    case_version: next.version,
  });
  const event = await one(
    db,
    "select id from private.outbox where resource_type='support_case' and resource_id=$1 and metadata->>'case_version'=$2",
    [id, String(next.version)],
  );
  await db.query(
    "insert into private.support_case_transitions(case_id,from_version,to_version,action,actor_id,assigned_to,status,reason,event_id,policy_version,guest_message_id) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [
      id,
      c.version,
      next.version,
      v.action,
      actor,
      next.assigned_to,
      next.status,
      v.reason,
      event.id,
      supportPolicyVersion,
      guestMessageId,
    ],
  );
  if (c.contact_id && v.action === "status")
    await enqueueGuestUpdate(db, id, event.id, "status");
  await audit(db, actor, `support.case_${v.action}`, id, {
    version: next.version,
    guest_message_id: guestMessageId,
    policy_version: supportPolicyVersion,
  });
  return next;
}

export async function supportCaseContext(db: DB, e: any, uid: string) {
  if (
    !supportCaseEvents.has(e.event_type) ||
    e.resource_type !== "support_case" ||
    !e.recipient_ids?.includes(uid) ||
    !Number.isSafeInteger(e.metadata?.case_version)
  )
    return null;
  // Validate the supplied envelope as well as the stored immutable receipt.
  const match = await one(
    db,
    `select c.status from private.support_cases c join private.support_case_transitions t on t.case_id=c.id
 where t.event_id=$1 and c.id=$2 and t.actor_id is not distinct from $3::uuid and t.to_version=$4
 and t.action=$5 and private.can_read_support_notice($1,$6)`,
    [
      e.id,
      e.resource_id,
      e.actor_id,
      e.metadata.case_version,
      e.event_type === "support.case_assigned" ? "assign" : "status",
      uid,
    ],
  );
  if (!match) return null;
  return {
    href: `/support-cases?id=${e.resource_id}`,
    body:
      e.event_type === "support.case_assigned"
        ? "A support case has been assigned to you. Open the secure support workspace to review it."
        : `Support case status: ${supportStatusLabels[match.status as keyof typeof supportStatusLabels]}. Open your secure support workspace for details. This does not change a booking or payment decision.`,
  };
}
export function supportCaseRoutes(app: Express) {
  app.get("/api/v1/support-cases/:id/history", async (req, res) => {
    const u = user(req),
      id = z.uuid().parse(req.params.id);
    let privileged = false;
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const c = await readSupportCase(db, id, u);
      const manager = c.can_manage;
      privileged = !!manager;
      return readAdminPage(
        db,
        {
          sql: `select t.id,t.status,t.to_version version,t.created_at,
          ${manager ? "t.action,t.reason,t.actor_id,t.guest_message_id,t.assigned_to,t.policy_version,actor.full_name actor_name,assignee.full_name assignee_name," : ""}
          t.created_at queue_time,''::text search_text
          from private.support_case_transitions t
          ${manager ? "left join public.profiles actor on actor.id=t.actor_id left join public.profiles assignee on assignee.id=t.assigned_to" : ""}
          where t.case_id=$3 ${manager ? "" : "and t.action='status'"}`,
          parameters: [id],
          newest: true,
        },
        [["all", "Case history"]],
        ["support-history", id, u.id, manager ? "admin" : "requester"],
        req.query,
      );
    });
    if (privileged)
      await auditStaffRead(
        u,
        req.authSessionId,
        "support_history",
        id,
        "support",
      );
    res.json(result);
  });
  app.get("/api/v1/support-cases", async (req, res) => {
    const u = user(req);
    let privileged = false;
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      const p = await one(
        db,
        "select private.has_staff_permission(id,'support') is_admin from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended'",
        [u.id],
      );
      ensure(p, 403, "Account access changed.");
      const manager =
        p.is_admin &&
        (u.is_admin || u.staff_permissions?.includes("support")) &&
        u.mfa_verified;
      privileged = !!manager;
      return readAdminPage(
        db,
        {
          sql: `select c.id,c.status,c.version,c.created_at,c.updated_at,${manager ? "c.assigned_to" : "null::uuid assigned_to"},c.conversation_id,case when c.contact_id is not null then 'guest' else 'account' end source,c.created_at queue_time,concat(c.id,' ',c.status) search_text from private.support_cases c where ${manager ? "true" : "c.requester_id=$3 and exists(select 1 from public.conversation_members m where m.conversation_id=c.conversation_id and m.user_id=c.requester_id and m.access_kind='participant')"}`,
          parameters: manager ? [] : [u.id],
          newest: true,
          filters: {
            open: "status<>'resolved'",
            received: "status='open'",
            in_progress: "status='in_progress'",
            waiting_on_requester: "status='waiting_on_requester'",
            resolved: "status='resolved'",
          },
        },
        supportCaseFilters,
        ["support-cases", u.id, manager ? "admin" : "requester"],
        req.query,
      );
    });
    if (privileged)
      await auditStaffRead(
        u,
        req.authSessionId,
        "support_queue",
        null,
        "support",
      );
    res.json(result);
  });
  app.get("/api/v1/support-cases/:id", async (req, res) => {
    const u = user(req),
      id = z.uuid().parse(req.params.id);
    const result = await readSupportCase(pool, id, u);
    if (result.can_manage)
      await auditStaffRead(u, req.authSessionId, "support_case", id, "support");
    res.json(result);
  });
  app.get("/api/v1/admin/support-assignees", async (req, res) => {
    const u = supportStaff(req);
    let privileged = false;
    const result = await transaction(async (db) => {
      await db.query(
        "set transaction isolation level repeatable read, read only",
      );
      await currentSupportStaff(db, u);
      privileged = true;
      return readAdminPage(
        db,
        {
          sql: `select id,full_name,created_at queue_time,concat(full_name,' ',id) search_text
            from public.profiles where private.has_staff_permission(id,'support')`,
        },
        [["all", "Available support team"]],
        ["support-assignees", u.id],
        req.query,
      );
    });
    if (privileged)
      await auditStaffRead(
        u,
        req.authSessionId,
        "support_assignees",
        null,
        "support",
      );
    res.json(result);
  });
  app.post("/api/v1/admin/support-cases/:id", async (req, res) => {
    const u = supportStaff(req),
      id = z.uuid().parse(req.params.id);
    res.json(await transaction((db) => changeSupportCase(db, id, u, req.body)));
  });
}
