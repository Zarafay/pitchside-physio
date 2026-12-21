import { beforeAll, afterAll, it, expect } from "vitest";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { conversationLifecycleContext } from "../apps/api/src/conversation-lifecycle.ts";
import { canReceive, fanoutEventBatch } from "../apps/api/src/events.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
const runtime = runtimePool();
let f: RefundFixture;
const threads: string[] = [];
beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
}, 120_000);
afterAll(async () => {
  if (f) {
    await transaction(async (db) => {
      await db.query(
        "delete from public.messages where conversation_id=any($1::uuid[])",
        [threads],
      );
      await db.query(
        "delete from public.conversations where id=any($1::uuid[])",
        [threads],
      );
    });
    await cleanupRefundFixture(f, { resources: threads });
  }
  await pool.end();
  await runtime.end();
});
async function api(path: string, who = "requester", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      ...(who === "guest"
        ? {}
        : { Authorization: `Bearer ${f.people[who].token}` }),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function fixture(kind = "support", status = "closed") {
  let j: any = null,
    b: any = null;
  if (kind === "booking") {
    const p = await paidRefundBooking(f);
    j = p.j;
    b = p.b;
  } else if (kind !== "support") {
    j = await one(
      pool,
      `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status,cover_type)
      values($1,$1,'PRIVATE closure fixture','Rugby','Dublin','PRIVATE venue',now()+interval '90 days',now()+interval '90 days'-interval '30 minutes',now()+interval '90 days'+interval '2 hours',$2,$3) returning *`,
      [f.people.requester.id, status, kind === "role" ? "seasonal" : "fixture"],
    );
    f.jobs.push(j.id);
  }
  const c = await one(
    pool,
    "insert into public.conversations(job_id,booking_id,kind) values($1,$2,$3) returning *",
    [j?.id ?? null, b?.id ?? null, kind],
  );
  threads.push(c.id);
  await pool.query(
    "insert into public.conversation_members(conversation_id,user_id,access_kind) values($1,$2,'participant'),($1,$3,$4)",
    [
      c.id,
      f.people.requester.id,
      kind === "support" ? f.people.admin.id : f.people.practitioner.id,
      kind === "support" ? "support_staff" : "candidate",
    ],
  );
  return { c, j, b };
}
const state = (p: any, action = "close", version = 1, who = "requester") =>
  api(`/conversations/${p.c.id}/state`, who, {
    action,
    expected_version: version,
  });
const send = (
  p: any,
  body = "PRIVATE message",
  who = "requester",
  id = randomUUID(),
) =>
  api(`/conversations/${p.c.id}/messages`, who, {
    body,
    client_message_id: id,
  });
const events = (p: any) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type in('conversation.closed','conversation.reopened') order by created_at",
    [p.c.id],
  );
it("closes support once, retains history, blocks sending, captures safe email and opens authorised history", async () => {
  const p = await fixture();
  const sent = await send(p);
  expect(sent.status).toBe(201);
  const results = await Promise.all([state(p), state(p)]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect(results.map((r) => r.data.replayed).sort()).toEqual([false, true]);
  const [e] = await events(p);
  expect(await events(p)).toHaveLength(1);
  for (const role of ["requester", "admin"]) {
    const capture = await waitForNotificationCapture(e.id, f.people[role].id);
    expect(capture.delivery.body).not.toContain("PRIVATE");
    const mail = await (
      await fetch(`http://127.0.0.1:55424/api/v1/message/${capture.captureId}`)
    ).json();
    expect(JSON.stringify(mail)).not.toContain("PRIVATE");
    expect(mobileNotificationRoute(capture.delivery.href)).toBe(
      `/messages/${p.c.id}`,
    );
    const history = await api(`/conversations/${p.c.id}/messages`, role);
    expect(history.status).toBe(200);
    expect(history.data.conversation).toMatchObject({
      state: "closed",
      lifecycle_version: 2,
      can_close: false,
      can_reopen: true,
    });
    expect(history.data.messages.map((m: any) => m.id)).toContain(sent.data.id);
    expect((await send(p, "late", role)).status).toBe(409);
  }
});
it("reopens without replaying stale close or message alerts; late command retries cannot reclose", async () => {
  const p = await fixture();
  const id = randomUUID();
  const sent = await send(p, "PRIVATE message", "requester", id);
  const messageEvent = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and metadata->>'message_id'=$2",
    [p.c.id, sent.data.id],
  );
  const d = {
    event_id: messageEvent.id,
    user_id: f.people.admin.id,
    email: f.people.admin.email,
    category: "MESSAGE",
    account_state: "active",
    is_admin: true,
  };
  expect(await canReceive(pool, d)).toBe(true);
  await state(p);
  expect(await canReceive(pool, d)).toBe(false);
  const [closed] = await events(p);
  expect((await send(p, "PRIVATE message", "requester", id)).data.id).toBe(
    sent.data.id,
  );
  expect((await state(p, "reopen", 2, "admin")).status).toBe(200);
  expect(await canReceive(pool, d)).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(false);
  expect(
    await conversationLifecycleContext(pool, closed, f.people.requester.id),
  ).toBeNull();
  const late = await state(p);
  expect(late.status).toBe(200);
  expect(late.data).toMatchObject({
    replayed: true,
    conversation: { state: "open", lifecycle_version: 3 },
  });
  expect(await events(p)).toHaveLength(2);
  const reopened = (await events(p))[1];
  expect(reopened.event_type).toBe("conversation.reopened");
  await waitForNotificationCapture(reopened.id, f.people.requester.id);
  expect((await send(p, "Follow-up")).status).toBe(201);
  expect((await state(p, "close", 1, "admin")).status).toBe(409);
});
it("rejects malformed release notices at fanout and delivery, preserving version-one legacy events only while open", async () => {
  const p = await fixture();
  const sent = await send(p);
  const delivery = {
    user_id: f.people.admin.id,
    email: f.people.admin.email,
    category: "MESSAGE",
    account_state: "active",
    is_admin: true,
  };
  const valid = { message_id: sent.data.id, lifecycle_version: 1 };
  await transaction(async (db) => {
    for (const [metadata, type, resource] of [
      [{}, "message.support_released", "conversation"],
      [
        { ...valid, message_id: "invalid" },
        "message.support_released",
        "conversation",
      ],
      [
        { ...valid, lifecycle_version: "1" },
        "message.support_released",
        "conversation",
      ],
      [
        { ...valid, lifecycle_version: null },
        "message.support_released",
        "conversation",
      ],
      [
        { ...valid, lifecycle_version: 0 },
        "message.support_released",
        "conversation",
      ],
      [
        { ...valid, lifecycle_version: 1e30 },
        "message.support_released",
        "conversation",
      ],
      [valid, "message.fixture_released", "conversation"],
      [valid, "message.support_released", "booking"],
    ]) {
      const e = await one(
        db,
        "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata) values($1,$2,$3,$4,$5,$6) returning *",
        [
          type,
          resource,
          p.c.id,
          f.people.requester.id,
          [f.people.admin.id],
          metadata,
        ],
      );
      for (const channel of ["email", "push"] as const)
        expect(
          await canReceive(db, { ...delivery, event_id: e.id }, channel),
        ).toBe(false);
      await fanoutEventBatch(db, [e]);
      expect(
        (
          await one(
            db,
            "select count(*)::int n from public.notifications where event_id=$1",
            [e.id],
          )
        ).n,
      ).toBe(0);
      expect(
        (
          await one(
            db,
            "select count(*)::int n from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1",
            [e.id],
          )
        ).n,
      ).toBe(0);
      expect(
        (
          await one(db, "select processed_at from private.outbox where id=$1", [
            e.id,
          ])
        ).processed_at,
      ).not.toBeNull();
    }
    const legacy = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata,processed_at) values('message.support_released','conversation',$1,$2,$3,$4,now()) returning *",
      [
        p.c.id,
        f.people.requester.id,
        [f.people.admin.id],
        { message_id: sent.data.id },
      ],
    );
    expect(await canReceive(db, { ...delivery, event_id: legacy.id })).toBe(
      true,
    );
    await db.query(
      "update public.conversations set state='closed',closed_at=now(),lifecycle_version=2 where id=$1",
      [p.c.id],
    );
    expect(await canReceive(db, { ...delivery, event_id: legacy.id })).toBe(
      false,
    );
    await db.query(
      "update public.conversations set state='open',closed_at=null,lifecycle_version=3 where id=$1",
      [p.c.id],
    );
    expect(await canReceive(db, { ...delivery, event_id: legacy.id })).toBe(
      false,
    );
  });
});
it.each(["fixture", "role"])(
  "allows manager closure of terminal %s opportunities and participant reopening",
  async (kind) => {
    const p = await fixture(kind, "open");
    expect((await state(p)).status).toBe(409);
    await pool.query("update public.jobs set status='closed' where id=$1", [
      p.j.id,
    ]);
    expect((await state(p, "close", 1, "practitioner")).status).toBe(409);
    expect((await state(p)).status).toBe(200);
    expect((await state(p, "reopen", 2, "practitioner")).status).toBe(200);
    expect(
      (await api(`/conversations/${p.c.id}/messages`, "practitioner")).data
        .conversation.state,
    ).toBe("open");
  },
);
it("keeps active booking and unresolved-review conversations open", async () => {
  const p = await fixture("booking");
  expect((await state(p)).status).toBe(409);
  await pool.query(
    "update public.bookings set status='completed' where id=$1",
    [p.b.id],
  );
  const c = await one(
    pool,
    "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'dispute','PRIVATE review') returning id",
    [p.b.id, f.people.requester.id],
  );
  expect((await state(p)).status).toBe(409);
  await pool.query("update public.cases set status='resolved' where id=$1", [
    c.id,
  ]);
  expect((await state(p)).status).toBe(200);
  expect(
    await one(
      pool,
      "select status,payment_status from public.bookings where id=$1",
      [p.b.id],
    ),
  ).toMatchObject({ status: "completed", payment_status: "paid" });
});
it("holds pending moderation while closed, permits rejection and releases only after reopening", async () => {
  const p = await fixture("fixture");
  const a = await send(p),
    b = await send(p, "PRIVATE other message");
  expect(a.data.status).toBe("pending");
  await state(p);
  expect(
    (await api(`/admin/messages/${a.data.id}`, "admin", { approve: true }))
      .status,
  ).toBe(409);
  expect(
    (await api(`/admin/messages/${b.data.id}`, "admin", { approve: false }))
      .status,
  ).toBe(200);
  expect(
    (await api(`/conversations/${p.c.id}/messages`)).data.structured_messages,
  ).toEqual([]);
  await state(p, "reopen", 2, "practitioner");
  expect(
    (await api(`/admin/messages/${a.data.id}`, "admin", { approve: true }))
      .status,
  ).toBe(200);
  const e = await one(
    pool,
    "select metadata from private.outbox where resource_id=$1 and metadata->>'message_id'=$2",
    [p.c.id, a.data.id],
  );
  expect(e.metadata.lifecycle_version).toBe(3);
});
it.each(["guest", "practitioner", "password"])(
  "denies unrelated or insufficiently authenticated %s closure",
  async (who) => {
    const p = await fixture();
    const result = await state(p, "close", 1, who);
    expect([401, 403, 404]).toContain(result.status);
    expect(await events(p)).toHaveLength(0);
  },
);
it("does not grant an unrelated administrator access to a personal fixture thread", async () => {
  const p = await fixture("fixture");
  expect((await state(p, "close", 1, "admin")).status).toBe(404);
});
it("denies wrong versions, unbound events, revoked support role and suspended recipients", async () => {
  const p = await fixture();
  expect((await state(p, "close", 99)).status).toBe(409);
  await state(p);
  const [e] = await events(p);
  for (const bad of [
    { ...e, metadata: { lifecycle_version: 1 } },
    { ...e, event_type: "conversation.reopened" },
    { ...e, actor_id: f.people.admin.id },
    { ...e, recipient_ids: [] },
    { ...e, resource_type: "profile" },
  ])
    expect(
      await conversationLifecycleContext(pool, bad, f.people.requester.id),
    ).toBeNull();
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect(
      await conversationLifecycleContext(pool, e, f.people.admin.id),
    ).toBeNull();
    expect((await state(p, "reopen", 2, "admin")).status).toBe(404);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect(
      await conversationLifecycleContext(pool, e, f.people.requester.id),
    ).toBeNull();
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
});
it("serializes a waiting API send behind closure and enforces the database insert boundary", async () => {
  const p = await fixture();
  const lock = await pool.connect();
  let pending: ReturnType<typeof send> | undefined;
  try {
    await lock.query("begin");
    await lock.query(
      "select id from public.conversations where id=$1 for update",
      [p.c.id],
    );
    const pid = (await lock.query("select pg_backend_pid() pid")).rows[0].pid;
    pending = send(p);
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where application_name='pitchside-runtime' and $1=any(pg_blocking_pids(pid))",
            [pid],
          )),
        { timeout: 5000 },
      )
      .toBe(true);
    await lock.query(
      "update public.conversations set state='closed',closed_at=now(),lifecycle_version=2 where id=$1",
      [p.c.id],
    );
    await lock.query("commit");
    expect((await pending).status).toBe(409);
  } finally {
    await lock.query("rollback");
    lock.release();
    if (pending) await pending;
  }
  await expect(
    runtime.query(
      "insert into public.messages(conversation_id,author_id,client_message_id,body) values($1,$2,$3,'late direct insert')",
      [p.c.id, f.people.requester.id, randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "40001" });
  expect(
    await rows(
      pool,
      "select id from public.messages where conversation_id=$1",
      [p.c.id],
    ),
  ).toHaveLength(0);
});
it("rolls closure and immutable receipt back if its event cannot commit", async () => {
  const p = await fixture();
  const name = "conversation_close_fault_" + randomUUID().replaceAll("-", "");
  try {
    await pool.query(
      `alter table private.outbox add constraint ${name} check(not(event_type='conversation.closed' and resource_id='${p.c.id}'::uuid)) not valid`,
    );
    expect((await state(p)).status).toBe(500);
    expect(
      await one(
        pool,
        "select state,lifecycle_version,closed_at from public.conversations where id=$1",
        [p.c.id],
      ),
    ).toEqual({ state: "open", lifecycle_version: 1, closed_at: null });
    expect(
      await rows(
        pool,
        "select * from private.conversation_transitions where conversation_id=$1",
        [p.c.id],
      ),
    ).toHaveLength(0);
  } finally {
    await pool.query(
      `alter table private.outbox drop constraint if exists ${name}`,
    );
  }
  expect((await state(p)).status).toBe(200);
  expect(await events(p)).toHaveLength(1);
  expect((await runtime.query("select current_user name")).rows[0].name).toBe(
    "pitchside_api",
  );
  expect(
    (
      await runtime.query(
        "select * from private.conversation_transitions where conversation_id=$1",
        [p.c.id],
      )
    ).rows,
  ).toHaveLength(1);
  for (const sql of [
    "update private.conversation_transitions set action='reopen'",
    "delete from private.conversation_transitions",
  ])
    await expect(runtime.query(sql)).rejects.toMatchObject({ code: "42501" });
  expect(
    await one(
      pool,
      "select has_schema_privilege('authenticated','private','usage') and has_table_privilege('authenticated','private.conversation_transitions','select') allowed",
    ),
  ).toEqual({ allowed: false });
});
