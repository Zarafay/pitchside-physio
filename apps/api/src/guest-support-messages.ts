import { requestAddress } from "./runtime-config.ts";
import { auditStaffRead } from "./staff-read-audit.ts";
import { guestSessionInput } from "./guest-support-input.ts";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Express } from "express";
import { supportStaff, type User } from "./auth.ts";
import { one, transaction, ensure, type DB } from "./db.ts";
import { guestSession, guestBudget } from "./guest-support-access.ts";
import {
  currentSupportStaff,
  readSupportCase,
  commitSupportTransition,
} from "./support-cases.ts";
import { emit, admins, audit } from "./events.ts";
import { enqueueGuestUpdate } from "./guest-support-updates.ts";
import { readAdminPage } from "./admin-page.ts";

export const guestMessageEvents = new Set([
  "support.guest_message_received",
  "support.guest_reply_sent",
]);
const replyShape = {
  request_id: z.uuid(),
  body: z.string().trim().min(1).max(4000),
};
const guestReplyInput = guestSessionInput.extend(replyShape).strict();
const staffReplyInput = z
  .object({
    ...replyShape,
    expected_version: z.number().int().positive().max(2147483646),
  })
  .strict();
export async function readGuestMessages(
  db: DB,
  caseId: string,
  reader: string,
  query: unknown = {},
) {
  return readAdminPage(
    db,
    {
      sql: `select id,author_kind,body,created_at,created_at queue_time,''::text search_text from private.guest_support_messages where case_id=$3`,
      parameters: [caseId],
      newest: true,
    },
    [["all", "Replies"]],
    ["guest-support-messages", caseId, reader],
    query,
  );
}
async function writeMessage(
  db: DB,
  c: any,
  kind: "guest" | "staff",
  actor: string | null,
  sessionId: string | null,
  v: { body: string; request_id: string; expected_version?: number },
) {
  const hash = createHash("sha256").update(v.body).digest("hex");
  const prior = await one(
    db,
    "select id,author_kind,author_id,request_hash from private.guest_support_messages where case_id=$1 and request_id=$2",
    [c.id, v.request_id],
  );
  if (prior) {
    ensure(
      prior.author_kind === kind &&
        prior.author_id === actor &&
        prior.request_hash === hash,
      409,
      "This reply changed. Send it as a new reply.",
    );
    return { id: prior.id, replayed: true };
  }
  if (kind === "staff") {
    ensure(
      c.version === v.expected_version,
      409,
      "This case changed. Refresh before replying.",
    );
    ensure(c.status !== "resolved", 409, "Reopen the case before replying.");
    ensure(
      await one(
        db,
        `select 1 from private.guest_support_preferences p join private.guest_support_challenges q on q.id=p.proof_id and q.contact_id=p.contact_id where p.contact_id=$1 and q.verified_at is not null and q.revoked_at is null`,
        [c.contact_id],
      ),
      409,
      "The guest must verify their mailbox before replies can be sent.",
    );
  }
  const id = randomUUID(),
    recipients = await admins(db, "support");
  if (kind === "guest")
    await emit(
      db,
      "support.guest_message_received",
      "support_guest_message",
      id,
      null,
      recipients,
      { case_id: c.id },
    );
  else
    await emit(
      db,
      "support.guest_reply_sent",
      "support_guest_message",
      id,
      actor,
      recipients,
      { case_id: c.id },
    );
  const event = await one(
    db,
    "select id from private.outbox where resource_type='support_guest_message' and resource_id=$1",
    [id],
  );
  await db.query(
    `insert into private.guest_support_messages(id,case_id,author_kind,author_id,guest_session_id,request_id,body,request_hash,event_id) values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, c.id, kind, actor, sessionId, v.request_id, v.body, hash, event.id],
  );
  const next =
    kind === "staff"
      ? "waiting_on_requester"
      : c.status === "resolved"
        ? "open"
        : c.status === "waiting_on_requester"
          ? "in_progress"
          : c.status;
  if (next !== c.status)
    await commitSupportTransition(
      db,
      c,
      actor,
      {
        action: "status",
        status: next,
        reason:
          kind === "guest"
            ? "Guest replied through verified enquiry access."
            : "Support replied through the secure guest enquiry.",
      },
      kind === "guest" ? id : null,
    );
  if (kind === "staff") await enqueueGuestUpdate(db, c.id, event.id, "reply");
  await audit(db, actor, "support.guest_message_created", id, {
    case_id: c.id,
    author_kind: kind,
  });
  return { id, replayed: false };
}
export async function replyAsGuest(input: unknown, ip: string) {
  const v = guestReplyInput.parse(input);
  await guestBudget("guest-support:reply-ip:v1", ip, 20, 60);
  await guestBudget("guest-support:reply-case:v1", v.reference, 30, 3600);
  return transaction(async (db) => {
    const c = await one(
      db,
      "select * from private.support_cases where contact_id=$1 for update",
      [v.reference],
    );
    const session = await guestSession(
      db,
      { reference: v.reference, session_secret: v.session_secret },
      true,
    );
    ensure(c, 404, "Enquiry not found.");
    return writeMessage(db, c, "guest", null, session.id, v);
  });
}
export async function replyAsStaff(
  db: DB,
  id: string,
  u: User,
  input: unknown,
) {
  const v = staffReplyInput.parse(input);
  const c = await one(
    db,
    "select * from private.support_cases where id=$1 for update",
    [id],
  );
  await one(db, "select id from public.profiles where id=$1 for share", [u.id]);
  await currentSupportStaff(db, u);
  ensure(c?.contact_id, 404, "Guest enquiry not found.");
  return writeMessage(db, c, "staff", u.id, null, v);
}
export async function updateGuestPreferences(input: unknown) {
  const v = guestSessionInput
    .extend({
      enabled: z.boolean(),
      expected_version: z.number().int().positive().max(2147483646),
    })
    .strict()
    .parse(input);
  return transaction(async (db) => {
    await one(
      db,
      "select id from private.support_cases where contact_id=$1 for update",
      [v.reference],
    );
    await guestSession(
      db,
      { reference: v.reference, session_secret: v.session_secret },
      true,
    );
    const p = await one(
      db,
      "select enabled,version from private.guest_support_preferences where contact_id=$1 for update",
      [v.reference],
    );
    ensure(
      p?.version === v.expected_version,
      409,
      "Email preferences changed. Refresh before saving.",
    );
    return one(
      db,
      "update private.guest_support_preferences set enabled=$2,version=version+1,updated_at=clock_timestamp() where contact_id=$1 returning enabled,version",
      [v.reference, v.enabled],
    );
  });
}
export async function guestMessageContext(db: DB, e: any, uid: string) {
  if (
    !guestMessageEvents.has(e.event_type) ||
    e.resource_type !== "support_guest_message" ||
    !e.recipient_ids?.includes(uid) ||
    typeof e.metadata?.case_id !== "string"
  )
    return null;
  const match = await one(
    db,
    `select m.case_id from private.guest_support_messages m where m.event_id=$1 and m.id=$2 and m.author_id is not distinct from $3::uuid and m.case_id::text=$4 and m.author_kind=$5 and private.can_read_guest_support_notice($1,$6)`,
    [
      e.id,
      e.resource_id,
      e.actor_id,
      e.metadata.case_id,
      e.event_type === "support.guest_message_received" ? "guest" : "staff",
      uid,
    ],
  );
  return match
    ? {
        href: `/support-cases?id=${match.case_id}`,
        body: "A secure guest enquiry has a new reply. Open the support workspace to read it.",
      }
    : null;
}
export function guestMessageRoutes(app: Express) {
  app.post("/api/v1/guest-support/reply", async (req, res) =>
    res.json(
      await replyAsGuest(
        req.body,
        requestAddress(req),
      ),
    ),
  );
  app.post("/api/v1/guest-support/preferences", async (req, res) =>
    res.json(await updateGuestPreferences(req.body)),
  );
  app.get(
    "/api/v1/admin/support-cases/:id/guest-messages",
    async (req, res) => {
      const u = supportStaff(req),
        id = z.uuid().parse(req.params.id);
      const result = await transaction(async (db) => {
        await db.query(
          "set transaction isolation level repeatable read, read only",
        );
        await currentSupportStaff(db, u);
        const c = await readSupportCase(db, id, u);
        ensure(c.source === "guest", 404, "Guest enquiry not found.");
        return readGuestMessages(db, id, u.id, req.query);
      });
      await auditStaffRead(
        u,
        req.authSessionId,
        "guest_messages",
        id,
        "support",
      );
      res.json(result);
    },
  );
  app.post(
    "/api/v1/admin/support-cases/:id/guest-messages",
    async (req, res) => {
      const u = supportStaff(req),
        id = z.uuid().parse(req.params.id);
      res.json(await transaction((db) => replyAsStaff(db, id, u, req.body)));
    },
  );
}
