import type { Express } from "express";
import { randomUUID } from "node:crypto";
import { openAccountSupport } from "./support-cases.ts";
import {
  conversationLifecycleView,
  changeConversationState,
} from "./conversation-lifecycle.ts";
import { z } from "zod";
import { user } from "./auth.ts";
import { pool, rows, one, transaction, ensure, type DB } from "./db.ts";
import { emit, admins } from "./events.ts";
import { uuid, structuredMessages, releaseMessage } from "./domain.ts";
import {
  accessibleConversation,
  conversationAccess,
  lockConversationAccess,
} from "./conversation-access.ts";
async function member(db: DB, id: string, uid: string) {
  uuid.parse(id);
  const c = await accessibleConversation(db, id, uid);
  ensure(c, 404, "Conversation not found.");
  return c;
}
export function messageRoutes(app: Express) {
  app.post("/api/v1/conversations/:id/state", async (req, res) => {
    const u = user(req),
      id = uuid.parse(req.params.id),
      v = z
        .object({
          action: z.enum(["close", "reopen"]),
          expected_version: z.number().int().positive(),
        })
        .strict()
        .parse(req.body);
    res.json(
      await transaction((db) =>
        changeConversationState(db, id, u, v.action, v.expected_version),
      ),
    );
  });
  app.patch("/api/v1/conversations/:id/preferences", async (req, res) => {
    const u = user(req),
      c = await member(pool, String(req.params.id), u.id),
      muted = z.boolean().parse(req.body.email_muted);
    await transaction(async (db) => {
      await lockConversationAccess(db, c.id, u.id);
      await db.query(
        "insert into public.conversation_members(conversation_id,user_id,email_muted,access_kind) values($1,$2,$3,'organisation_staff') on conflict(conversation_id,user_id) do update set email_muted=excluded.email_muted",
        [c.id, u.id, muted],
      );
      await emit(db, "preferences.changed", "profile", u.id, u.id, [u.id]);
    });
    res.json({ ok: true, email_muted: muted });
  });
  app.get("/api/v1/conversations", async (req, res) => {
    const u = user(req);
    const cs = await rows(
      pool,
      `select c.*,j.title,coalesce((select count(*)::int from public.messages x where x.conversation_id=c.id and x.author_id<>$1 and x.status='released' and not exists(select 1 from private.message_reads r where r.message_id=x.id and r.user_id=$1)),0) unread from public.conversations c left join public.conversation_members m on m.conversation_id=c.id and m.user_id=$1 left join public.jobs j on j.id=c.job_id where ${conversationAccess.replaceAll("$2", "$1")} order by c.created_at desc`,
      [u.id],
    );
    res.json(cs);
  });
  app.get("/api/v1/conversations/:id/messages", async (req, res) => {
    const u = user(req),
      c = await member(pool, String(req.params.id), u.id);
    let before: { conversation: string; at: string; id: string } | null = null;
    if (req.query.before !== undefined) {
      try {
        const encoded = z
          .string()
          .max(512)
          .regex(/^[A-Za-z0-9_-]+$/)
          .parse(req.query.before);
        before = z
          .object({
            conversation: z.uuid(),
            at: z.iso.datetime({ precision: 6 }),
            id: z.uuid(),
          })
          .strict()
          .parse(
            JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
          );
      } catch {
        ensure(false, 400, "Invalid message history cursor.");
      }
      ensure(
        before?.conversation === c.id,
        400,
        "This history cursor belongs to another conversation.",
      );
    }
    let target: any = null;
    if (req.query.message !== undefined) {
      ensure(!before, 400, "Choose a message or a history cursor, not both.");
      const id = uuid.parse(req.query.message);
      target = await one(
        pool,
        `select id,to_char(created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from public.messages where id=$1 and conversation_id=$2 and (status='released' or author_id=$3)`,
        [id, c.id, u.id],
      );
      ensure(target, 404, "Message not found.");
    }
    const pageSize = 50;
    const ms = await rows(
      pool,
      `select m.id,m.body,m.status,m.created_at,to_char(m.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,m.author_id=$2 as mine,(m.author_id=$2 and exists(select 1 from private.message_reports r where r.message_id=m.id and r.status='removed')) as removed_after_review,(m.author_id=$2 or exists(select 1 from private.message_reads r where r.message_id=m.id and r.user_id=$2)) as read,case when c.kind='fixture' then case when exists(select 1 from public.conversation_members cm where cm.conversation_id=c.id and cm.user_id=m.author_id and (cm.access_kind='candidate' or (cm.access_kind='participant' and j.organisation_id is null and m.author_id<>j.owner_id))) then 'Practitioner' else 'Requester' end else p.full_name end as author from public.messages m join public.profiles p on p.id=m.author_id join public.conversations c on c.id=m.conversation_id left join public.jobs j on j.id=c.job_id where m.conversation_id=$1 and (m.status='released' or m.author_id=$2) and ($3::timestamptz is null or (m.created_at,m.id)<($3::timestamptz,$4::uuid)) and ($6::timestamptz is null or (m.created_at,m.id)<=($6::timestamptz,$7::uuid)) order by m.created_at desc,m.id desc limit $5`,
      [
        c.id,
        u.id,
        before?.at ?? null,
        before?.id ?? null,
        pageSize + 1,
        target?.at ?? null,
        target?.id ?? null,
      ],
    );
    const hasOlder = ms.length > pageSize;
    const page = ms.slice(0, pageSize);
    const oldest = page.at(-1);
    const nextCursor =
      hasOlder && oldest
        ? Buffer.from(
            JSON.stringify({
              conversation: c.id,
              at: oldest.cursor_at,
              id: oldest.id,
            }),
          ).toString("base64url")
        : null;
    res.json({
      conversation: {
        ...c,
        ...(await conversationLifecycleView(pool, c, u.id)),
      },
      messages: page.reverse().map(({ cursor_at, ...message }) => message),
      next_cursor: nextCursor,
      focused_message: target?.id ?? null,
      structured_messages:
        c.kind === "fixture" && c.state === "open" ? structuredMessages : [],
    });
  });
  app.post("/api/v1/conversations/:id/read", async (req, res) => {
    const u = user(req),
      c = await member(pool, String(req.params.id), u.id);
    const ids = [
      ...new Set(
        z
          .object({ message_ids: z.array(uuid).max(50).default([]) })
          .parse(req.body ?? {}).message_ids,
      ),
    ];
    const acknowledged = await transaction(async (db) => {
      await lockConversationAccess(db, c.id, u.id);
      const visible = await rows(
        db,
        "select id from public.messages where conversation_id=$1 and id=any($2::uuid[]) and status='released' and author_id<>$3",
        [c.id, ids, u.id],
      );
      ensure(visible.length === ids.length, 404, "Messages not available.");
      await db.query(
        "insert into private.message_reads(message_id,user_id) select unnest($1::uuid[]),$2 on conflict do nothing",
        [ids, u.id],
      );
      return ids.length;
    });
    res.json({ ok: true, acknowledged });
  });
  app.post("/api/v1/conversations/:id/messages", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          body: z.string().trim().min(1).max(4000),
          client_message_id: z.uuid(),
        })
        .parse(req.body);
    const m = await transaction(async (db) => {
      const c = await lockConversationAccess(
        db,
        uuid.parse(req.params.id),
        u.id,
      );
      await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
        `${u.id}:${v.client_message_id}`,
      ]);
      const old = await one(
        db,
        "select id,status,conversation_id,body from public.messages where author_id=$1 and client_message_id=$2",
        [u.id, v.client_message_id],
      );
      if (old) {
        ensure(
          old.conversation_id === c.id && old.body === v.body,
          409,
          "This message identifier was already used for different content.",
        );
        return { id: old.id, status: old.status };
      }
      ensure(
        c.state === "open",
        409,
        "This conversation is closed. Reopen it before sending a message.",
      );
      const pending =
        c.kind === "fixture" && !structuredMessages.includes(v.body);
      const msg = await one(
        db,
        "insert into public.messages(conversation_id,author_id,client_message_id,body,status) values($1,$2,$3,$4,$5) returning *",
        [
          c.id,
          u.id,
          v.client_message_id,
          v.body,
          pending ? "pending" : "released",
        ],
      );
      if (pending)
        await emit(
          db,
          "message.moderation_pending",
          "conversation",
          c.id,
          u.id,
          [u.id, ...(await admins(db))],
        );
      else await releaseMessage(db, msg, u.id);
      return { id: msg.id, status: msg.status };
    });
    res.status(201).json(m);
  });
  app.post("/api/v1/support", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          body: z.string().trim().min(10).max(4000),
          request_id: z.uuid().optional(),
        })
        .strict()
        .parse(req.body);
    res.json(
      await transaction((db) =>
        openAccountSupport(db, u, v.body, v.request_id ?? randomUUID()),
      ),
    );
  });
}
