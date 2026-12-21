import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { releaseMessage } from "../apps/api/src/domain.ts";
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { messageIsVisible } from "../packages/contracts/src/use-conversation.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { pool, rows, one, transaction } from "../apps/api/src/db.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
const people: Record<string, any> = {};
const thread = randomUUID();
async function get(who = "reader", query = "", id = thread) {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/conversations/${id}/messages${query}`,
    { headers: { Authorization: `Bearer ${people[who]?.token || ""}` } },
  );
  return { status: r.status, data: await r.json() };
}
beforeAll(() => waitForSharedIPBudget({ api: 100, auth: 5, mfa: 0 }), 65000);
beforeAll(async () => {
  for (const name of ["reader", "writer", "outsider"]) {
    const email = `history-${name}-${randomUUID()}@example.test`,
      password = localDemoPassword();
    const a = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(a.error).toBeNull();
    const id = a.data.user!.id;
    people[name] = { id };
    await pool.query(
      "insert into public.profiles(id,email,full_name) values($1,$2,$3)",
      [id, email, `History ${name}`],
    );
    const login = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(login.error).toBeNull();
    people[name].token = login.data.session!.access_token;
  }
  await pool.query(
    "insert into public.conversations(id,kind) values($1,'support')",
    [thread],
  );
  await pool.query(
    "insert into public.conversation_members(conversation_id,user_id) values($1,$2),($1,$3)",
    [thread, people.reader.id, people.writer.id],
  );
  // Multiple IDs share each exact microsecond timestamp. A millisecond cursor loses rows.
  await pool.query(
    "insert into public.messages(conversation_id,author_id,client_message_id,body,created_at) select $1,$2,gen_random_uuid(),'History message '||n,'2026-01-01T12:00:00.000001Z'::timestamptz + (n/3)*interval '1 microsecond' from generate_series(1,211) n",
    [thread, people.writer.id],
  );
  await pool.query(
    "insert into public.messages(conversation_id,author_id,client_message_id,body,status,created_at) values($1,$2,gen_random_uuid(),'Private pending','pending','2026-01-02'),($1,$2,gen_random_uuid(),'Private rejected','rejected','2026-01-02')",
    [thread, people.writer.id],
  );
});
afterAll(async () => {
  const captures = new Set<string>();
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=$1",
    [thread],
  )) {
    const capture = await findLocalCapture(d);
    if (capture.outcome === "matched") captures.add(capture.capture_id);
  }
  await pool.query(
    "delete from private.deliveries where notification_id in(select id from public.notifications where event_id in(select id from private.outbox where resource_id=$1))",
    [thread],
  );
  await pool.query(
    "delete from public.notifications where event_id in(select id from private.outbox where resource_id=$1)",
    [thread],
  );
  await pool.query("delete from private.outbox where resource_id=$1", [thread]);
  await deleteLocalCaptures(captures);
  await pool.query("delete from public.messages where conversation_id=$1", [
    thread,
  ]);
  await pool.query(
    "delete from public.conversation_members where conversation_id=$1",
    [thread],
  );
  await pool.query("delete from public.conversations where id=$1", [thread]);
  for (const { id } of Object.values(people)) {
    await pool.query("delete from public.profiles where id=$1", [id]);
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  }
  await pool.end();
});
describe("Complete, private conversation history", () => {
  it("opens the latest 50 visible messages, in deterministic chronological order", async () => {
    const r = await get();
    expect(r.status).toBe(200);
    const expected = await rows(
      pool,
      "select id from public.messages where conversation_id=$1 and status='released' order by created_at desc,id desc limit 50",
      [thread],
    );
    expect(r.data.messages.map((m: any) => m.id)).toEqual(
      expected.reverse().map((m) => m.id),
    );
    expect(r.data.next_cursor).toBeTypeOf("string");
  });
  it("walks every page without duplicates or omissions across microseconds and equal timestamps", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const r = await get(
        "reader",
        cursor ? `?before=${encodeURIComponent(cursor)}` : "",
      );
      expect(r.status).toBe(200);
      expect(r.data.messages.length).toBeLessThanOrEqual(50);
      seen.unshift(...r.data.messages.map((m: any) => m.id));
      cursor = r.data.next_cursor;
      if (!cursor) break;
    }
    const expected = await rows(
      pool,
      "select id from public.messages where conversation_id=$1 and status='released' order by created_at,id",
      [thread],
    );
    expect(seen).toEqual(expected.map((m) => m.id));
    expect(new Set(seen).size).toBe(211);
    expect(cursor).toBeNull();
  });
  it("keeps other authors pending/rejected content private and does not grant access through a cursor", async () => {
    const own = await get("writer");
    expect(
      own.data.messages.some((m: any) => m.body === "Private pending"),
    ).toBe(true);
    const read = await get();
    expect(read.data.messages.some((m: any) => m.status !== "released")).toBe(
      false,
    );
    expect(
      (
        await get(
          "outsider",
          `?before=${encodeURIComponent(own.data.next_cursor)}`,
        )
      ).status,
    ).toBe(404);
    expect((await get("reader", "", randomUUID())).status).toBe(404);
  });
  it("rejects malformed or cross-conversation cursors", async () => {
    for (const value of [
      "bad",
      Buffer.from("{}").toString("base64url"),
      Buffer.from(
        JSON.stringify({
          conversation: randomUUID(),
          at: "2026-01-01T00:00:00.000001Z",
          id: randomUUID(),
        }),
      ).toString("base64url"),
    ])
      expect((await get("reader", `?before=${value}`)).status).toBe(400);
  });
  it("shows new messages on refresh without shifting an already opened older page", async () => {
    const first = await get();
    const query = `?before=${encodeURIComponent(first.data.next_cursor)}`;
    const older = await get("reader", query);
    const id = randomUUID();
    await pool.query(
      "insert into public.messages(id,conversation_id,author_id,client_message_id,body) values($1,$2,$3,gen_random_uuid(),'Newest history message')",
      [id, thread, people.writer.id],
    );
    expect((await get()).data.messages.at(-1).id).toBe(id);
    expect(
      (await get("reader", query)).data.messages.map((m: any) => m.id),
    ).toEqual(older.data.messages.map((m: any) => m.id));
  });
});

async function unread() {
  const r = await fetch("http://127.0.0.1:4100/api/v1/conversations", {
    headers: { Authorization: `Bearer ${people.reader.token}` },
  });
  expect(r.status).toBe(200);
  return (await r.json()).find((c: any) => c.id === thread).unread;
}
async function ack(ids: string[], who = "reader") {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/conversations/${thread}/read`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${people[who].token}`,
      },
      body: JSON.stringify({ message_ids: ids }),
    },
  );
  return { status: r.status, data: await r.json() };
}
describe("Visible-message receipts and precise notification links", () => {
  it("counts unseen messages individually, never bulk-reads on open, and retries receipts idempotently", async () => {
    const before = await unread();
    expect(before).toBe(212);
    expect((await ack([])).status).toBe(200);
    expect(await unread()).toBe(before);
    const page = (await get()).data.messages;
    const ids = page.slice(0, 3).map((m: any) => m.id);
    for (let n = 0; n < 2; n++)
      expect((await ack(ids)).data.acknowledged).toBe(3);
    expect(await unread()).toBe(before - 3);
    const refreshed = (await get()).data.messages;
    expect(refreshed.filter((m: any) => m.read).map((m: any) => m.id)).toEqual(
      ids,
    );
    const exported = JSON.parse(
      (await buildAccountExport(pool, people.reader.id)).payload,
    );
    expect(
      exported.sections.message_read_receipts
        .map((r: any) => r.message_id)
        .sort(),
    ).toEqual(ids.sort());
    expect(
      JSON.parse((await buildAccountExport(pool, people.outsider.id)).payload)
        .sections.message_read_receipts,
    ).toEqual([]);
  });
  it("rejects hidden, unrelated, own, oversized or unauthorized receipt requests without changing counts", async () => {
    const before = await unread();
    const pending = await one(
      pool,
      "select id from public.messages where conversation_id=$1 and status='pending'",
      [thread],
    );
    for (const ids of [
      [pending.id],
      [randomUUID()],
      Array.from({ length: 51 }, () => randomUUID()),
    ])
      expect((await ack(ids)).status).toBe(ids.length > 50 ? 400 : 404);
    const latest = (await get()).data.messages.at(-1).id;
    expect((await ack([latest], "outsider")).status).toBe(404);
    expect((await ack([latest], "writer")).status).toBe(404);
    expect(await unread()).toBe(before);
  });
  it("targets an older message precisely and keeps hidden targets and cursor combinations private", async () => {
    const old = await one(
      pool,
      "select id from public.messages where conversation_id=$1 and status='released' order by created_at,id limit 1",
      [thread],
    );
    const r = await get("reader", `?message=${old.id}`);
    expect(r.status).toBe(200);
    expect(r.data.focused_message).toBe(old.id);
    expect(r.data.messages.at(-1).id).toBe(old.id);
    const hidden = await one(
      pool,
      "select id from public.messages where conversation_id=$1 and status='pending'",
      [thread],
    );
    expect((await get("reader", `?message=${hidden.id}`)).status).toBe(404);
    expect((await get("outsider", `?message=${old.id}`)).status).toBe(404);
    expect((await get("reader", `?message=${randomUUID()}`)).status).toBe(404);
    const page = await get();
    expect(
      (
        await get(
          "reader",
          `?message=${old.id}&before=${page.data.next_cursor}`,
        )
      ).status,
    ).toBe(400);
  });
  it("makes late moderation unread and delivers the exact message link in inbox and local email", async () => {
    const before = await unread();
    const m = await one(
      pool,
      "insert into public.messages(conversation_id,author_id,client_message_id,body,status,created_at) values($1,$2,gen_random_uuid(),'Late moderated history message','pending','2025-01-01') returning *",
      [thread, people.writer.id],
    );
    await pool.query(
      "update public.conversation_members set last_read_at=now() where conversation_id=$1 and user_id=$2",
      [thread, people.reader.id],
    );
    expect(await unread()).toBe(before);
    await transaction((db) => releaseMessage(db, m, people.writer.id));
    expect(await unread()).toBe(before + 1);
    for (let i = 0; i < 6; i++) {
      await processEvents();
      await deliverEmails();
    }
    const note = await one(
      pool,
      "select n.*,e.metadata from public.notifications n join private.outbox e on e.id=n.event_id where e.resource_id=$1 and n.user_id=$2 and e.metadata->>'message_id'=$3",
      [thread, people.reader.id, m.id],
    );
    expect(note.href).toBe(`/messages?thread=${thread}&message=${m.id}`);
    expect(note.metadata).toEqual({ message_id: m.id, lifecycle_version: 1 });
    const d = await vi.waitFor(
      async () => {
        const current = await one(
          pool,
          "select * from private.deliveries where notification_id=$1 and channel='email'",
          [note.id],
        );
        expect(current?.status).toBe("accepted");
        expect((await findLocalCapture(current)).outcome).toBe("matched");
        return current;
      },
      { timeout: 4000, interval: 50 },
    );
    const r = await get("reader", `?message=${m.id}`);
    expect(r.data.messages.at(-1)).toMatchObject({ id: m.id, read: false });
    await ack([m.id]);
    expect(await unread()).toBe(before);
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          d.id,
        ])
      ).status,
    ).toBe("accepted");
  }, 20000);
  it("maps exact-message links safely and clips visibility to the real viewport", () => {
    const id = randomUUID();
    expect(
      mobileNotificationRoute(`/messages?thread=${thread}&message=${id}`),
    ).toBe(`/messages/${thread}?message=${id}`);
    expect(
      mobileNotificationRoute(`/messages?thread=${thread}&message=../../admin`),
    ).toBe("/profile");
    expect(messageIsVisible(500, 100, 0, 400)).toBe(false);
    expect(messageIsVisible(350, 100, 0, 400)).toBe(true);
    expect(messageIsVisible(-900, 1000, 0, 400)).toBe(false);
    expect(messageIsVisible(0, 1000, 0, 400)).toBe(true);
  });
  it("removes private receipt history when the reader account closes", async () => {
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.message_reads where user_id=$1",
          [people.reader.id],
        )
      ).n,
    ).toBeGreaterThan(0);
    await pool.query(
      "update public.profiles set account_state='closed' where id=$1",
      [people.reader.id],
    );
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.message_reads where user_id=$1",
          [people.reader.id],
        )
      ).n,
    ).toBe(0);
  });
});
