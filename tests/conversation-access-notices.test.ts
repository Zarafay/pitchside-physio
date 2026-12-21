import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { conversationAccessNoticeContext } from "../apps/api/src/conversation-access-notices.ts";
import { emit, canReceive, processEvents } from "../apps/api/src/events.ts";
import { finishOwnership } from "../apps/api/src/ownership-lifecycle.ts";
import { lockOrganisation } from "../apps/api/src/organisation-lock.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
const runtime = runtimePool();
beforeAll(() => waitForSharedIPBudget({ api: 80, auth: 0, mfa: 0 }), 65000);
let f: RefundFixture;
const orgs: string[] = [],
  threads: string[] = [];
beforeAll(async () => {
  f = await createRefundFixture();
});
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
      await db.query(
        "delete from public.organisation_invites where organisation_id=any($1::uuid[])",
        [orgs],
      );
    });
    await cleanupRefundFixture(f, { organisations: orgs, resources: threads });
  }
  await pool.end();
  await runtime.end();
});
async function api(
  path: string,
  who = "requester",
  body?: any,
  method?: string,
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: method || (body ? "POST" : "GET"),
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
async function fixture(role: string | null = "manager", candidate = false) {
  const o = await one(
    pool,
    "insert into public.organisations(name,county) values('PRIVATE team name','Dublin') returning id",
  );
  orgs.push(o.id);
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner')",
    [o.id, f.people.requester.id],
  );
  if (role)
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,$3)",
      [o.id, f.people.admin.id, role],
    );
  const j = await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status)
    values($1,$1,$2,'PRIVATE fixture','Rugby','Dublin','PRIVATE venue',now()+interval '90 days',now()+interval '90 days'-interval '30 minutes',now()+interval '90 days'+interval '2 hours','open') returning *`,
    [f.people.requester.id, o.id],
  );
  f.jobs.push(j.id);
  const cs: string[] = [];
  for (let i = 0; i < 2; i++) {
    const c = await one(
      pool,
      "insert into public.conversations(job_id,kind) values($1,'fixture') returning id",
      [j.id],
    );
    threads.push(c.id);
    cs.push(c.id);
    await pool.query(
      "insert into public.conversation_members(conversation_id,user_id,access_kind) values($1,$2,'organisation_staff'),($1,$3,'candidate')",
      [
        c.id,
        f.people.requester.id,
        candidate && i === 1 ? f.people.admin.id : f.people.practitioner.id,
      ],
    );
  }
  return { o, j, cs };
}
const change = (p: any, role: string) =>
  api(`/organisations/${p.o.id}/members/${f.people.admin.id}`, "requester", {
    role,
  });
async function events(p: any) {
  return rows(
    pool,
    `select e.* from private.outbox e join private.conversation_access_changes r on r.id::text=e.metadata->>'access_change_id'
    where r.organisation_id=$1 and e.event_type='conversation.access_changed' order by e.created_at`,
    [p.o.id],
  );
}
it("sends one content-free inbox/email notice for a removal affecting multiple conversations", async () => {
  const p = await fixture();
  expect((await change(p, "remove")).status).toBe(200);
  const es = await events(p);
  expect(es).toHaveLength(1);
  const e = es[0];
  expect(e).toMatchObject({
    resource_type: "profile",
    resource_id: f.people.admin.id,
    recipient_ids: [f.people.admin.id],
  });
  expect(JSON.stringify(e)).not.toContain("PRIVATE");
  expect(
    await one(
      pool,
      "select gained,lost from private.conversation_access_changes where id=$1",
      [e.metadata.access_change_id],
    ),
  ).toEqual({ gained: 0, lost: 2 });
  const capture = await waitForNotificationCapture(e.id, f.people.admin.id);
  expect(capture.delivery.href).toBe("/messages");
  const mail = await (
    await fetch(`http://127.0.0.1:55424/api/v1/message/${capture.captureId}`)
  ).json();
  expect(JSON.stringify(mail)).not.toContain("PRIVATE");
  expect(mobileNotificationRoute(capture.delivery.href)).toBe("/messages");
  const note = await one(
    pool,
    "select id from public.notifications where event_id=$1 and user_id=$2",
    [e.id, f.people.admin.id],
  );
  expect((await api(`/notifications/${note.id}`, "admin")).data.href).toBe(
    "/messages",
  );
  for (const c of p.cs)
    expect((await api(`/conversations/${c}/messages`, "admin")).status).toBe(
      404,
    );
  expect(
    (await api(`/conversations/${p.cs[0]}/messages`, "practitioner")).status,
  ).toBe(200);
  expect(
    (await api(`/conversations/${p.cs[0]}/messages`, "requester")).status,
  ).toBe(200);
  expect((await change(p, "remove")).status).toBe(404);
  expect(await events(p)).toHaveLength(1);
});
it("keeps independent candidate access and does not claim that own thread was revoked", async () => {
  const p = await fixture("manager", true);
  expect((await change(p, "finance")).status).toBe(200);
  const [e] = await events(p);
  expect(
    await one(
      pool,
      "select gained,lost from private.conversation_access_changes where id=$1",
      [e.metadata.access_change_id],
    ),
  ).toEqual({ gained: 0, lost: 1 });
  expect(
    (await api(`/conversations/${p.cs[0]}/messages`, "admin")).status,
  ).toBe(404);
  expect(
    (await api(`/conversations/${p.cs[1]}/messages`, "admin")).status,
  ).toBe(200);
  expect((await change(p, "remove")).status).toBe(200);
  expect(await events(p)).toHaveLength(1);
});
it("serializes concurrent promotions and emits once; identical role retry emits nothing", async () => {
  const p = await fixture("finance");
  const results = await Promise.all([
    change(p, "manager"),
    change(p, "manager"),
  ]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  const es = await events(p);
  expect(es).toHaveLength(1);
  expect(
    await one(
      pool,
      "select gained,lost from private.conversation_access_changes where id=$1",
      [es[0].metadata.access_change_id],
    ),
  ).toEqual({ gained: 2, lost: 0 });
  await waitForNotificationCapture(es[0].id, f.people.admin.id);
});
it("produces a grant notice when a manager accepts an invitation to existing threads", async () => {
  const p = await fixture(null);
  const invite = await api(`/organisations/${p.o.id}/invite`, "requester", {
    email: f.people.admin.email,
    role: "manager",
  });
  expect(invite.status).toBe(200);
  expect(
    (
      await api(`/invitations/${invite.data.id}/respond`, "admin", {
        accept: true,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await api(`/invitations/${invite.data.id}/respond`, "admin", {
        accept: true,
      })
    ).status,
  ).toBe(200);
  const es = await events(p);
  expect(es).toHaveLength(1);
  expect(
    await one(
      pool,
      "select gained,lost from private.conversation_access_changes where id=$1",
      [es[0].metadata.access_change_id],
    ),
  ).toEqual({ gained: 2, lost: 0 });
});
it("records finance-to-owner access when the existing ownership workflow commits", async () => {
  const p = await fixture("finance");
  await transaction(async (db) => {
    await lockOrganisation(db, p.o.id);
    const r = await one(
      db,
      `insert into private.ownership_requests(organisation_id,proposer_id,target_id,proposer_revision,target_revision,expires_at)
      select $1,$2,$3,a.revision,b.revision,now()+interval '1 day' from public.memberships a,public.memberships b
      where a.organisation_id=$1 and b.organisation_id=$1 and a.user_id=$2 and b.user_id=$3 returning *`,
      [p.o.id, f.people.requester.id, f.people.admin.id],
    );
    await finishOwnership(db, r, "accepted", f.people.admin.id);
  });
  const es = await events(p);
  expect(es).toHaveLength(1);
  expect(
    await one(
      pool,
      "select gained,lost from private.conversation_access_changes where id=$1",
      [es[0].metadata.access_change_id],
    ),
  ).toEqual({ gained: 2, lost: 0 });
  expect(
    (await api(`/conversations/${p.cs[0]}/messages`, "requester")).status,
  ).toBe(200);
});
it("rejects forged receipt bindings, unrelated audiences and suspended recipients", async () => {
  const p = await fixture();
  expect((await change(p, "remove")).status).toBe(200);
  const [e] = await events(p);
  expect(
    await conversationAccessNoticeContext(pool, e, f.people.admin.id),
  ).toBeTruthy();
  for (const bad of [
    { ...e, resource_type: "conversation" },
    { ...e, resource_id: f.people.requester.id },
    { ...e, actor_id: f.people.admin.id },
    { ...e, recipient_ids: [] },
    { ...e, metadata: { access_change_id: "invalid" } },
    { ...e, metadata: { access_change_id: randomUUID() } },
  ])
    expect(
      await conversationAccessNoticeContext(pool, bad, f.people.admin.id),
    ).toBeNull();
  expect(
    await conversationAccessNoticeContext(pool, e, f.people.requester.id),
  ).toBeNull();
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.admin.id],
  );
  try {
    expect(
      await conversationAccessNoticeContext(pool, e, f.people.admin.id),
    ).toBeNull();
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.admin.id],
    );
  }
});
it.each(["email", "push"] as const)(
  "rechecks queued message %s access even for an administrator",
  async (channel) => {
    const p = await fixture();
    const m = await one(
      pool,
      "insert into public.messages(conversation_id,author_id,client_message_id,body,status) values($1,$2,$3,'PRIVATE message','released') returning id",
      [p.cs[0], f.people.requester.id, randomUUID()],
    );
    await emit(
      pool,
      "message.fixture_released",
      "conversation",
      p.cs[0],
      f.people.requester.id,
      [f.people.admin.id],
      { message_id: m.id },
    );
    const e = await one(
      pool,
      "select * from private.outbox where resource_id=$1 and metadata->>'message_id'=$2",
      [p.cs[0], m.id],
    );
    const d = {
      event_id: e.id,
      user_id: f.people.admin.id,
      email: f.people.admin.email,
      category: "MESSAGE",
      is_admin: true,
      account_state: "active",
    };
    expect(await canReceive(pool, d, channel)).toBe(true);
    expect((await change(p, "remove")).status).toBe(200);
    expect(await canReceive(pool, d, channel)).toBe(false);
    // A late event with the former audience must not fan out, even to an admin.
    await emit(
      pool,
      "message.fixture_released",
      "conversation",
      p.cs[0],
      f.people.requester.id,
      [f.people.admin.id],
      { message_id: m.id, delayed_after_revocation: true },
    );
    const late = await one(
      pool,
      "select id from private.outbox where resource_id=$1 and metadata->>'delayed_after_revocation'='true'",
      [p.cs[0]],
    );
    await processEvents();
    expect(
      await rows(
        pool,
        "select id from public.notifications where event_id=$1",
        [late.id],
      ),
    ).toHaveLength(0);
    expect(
      (
        await api(`/conversations/${p.cs[0]}/messages`, "admin", {
          body: "late message",
          client_message_id: randomUUID(),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(
          `/conversations/${p.cs[0]}/preferences`,
          "admin",
          { email_muted: true },
          "PATCH",
        )
      ).status,
    ).toBe(404);
  },
);
it("denies a send that waited behind an organisation membership removal", async () => {
  const p = await fixture();
  const lock = await pool.connect();
  let pending: ReturnType<typeof api> | undefined;
  try {
    await lock.query("begin");
    await lockOrganisation(lock, p.o.id);
    const pid = (await lock.query("select pg_backend_pid() pid")).rows[0].pid;
    pending = api(`/conversations/${p.cs[0]}/messages`, "admin", {
      body: "late message",
      client_message_id: randomUUID(),
    });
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
      "delete from public.memberships where organisation_id=$1 and user_id=$2",
      [p.o.id, f.people.admin.id],
    );
    await lock.query("commit");
    expect((await pending).status).toBe(404);
    expect(
      await one(
        pool,
        "select id from public.messages where conversation_id=$1",
        [p.cs[0]],
      ),
    ).toBeUndefined();
  } finally {
    await lock.query("rollback");
    lock.release();
    if (pending) await pending;
  }
});
it("rolls back membership and receipt when durable notification insertion fails", async () => {
  const p = await fixture();
  const constraint =
    "conversation_access_fault_" + randomUUID().replaceAll("-", "");
  try {
    await pool.query(
      `alter table private.outbox add constraint ${constraint} check(not(event_type='conversation.access_changed' and resource_id='${f.people.admin.id}'::uuid)) not valid`,
    );
    expect((await change(p, "remove")).status).toBe(500);
    expect(
      await one(
        pool,
        "select role from public.memberships where organisation_id=$1 and user_id=$2",
        [p.o.id, f.people.admin.id],
      ),
    ).toEqual({ role: "manager" });
    expect(await events(p)).toHaveLength(0);
    expect(
      await rows(
        pool,
        "select id from private.conversation_access_changes where organisation_id=$1",
        [p.o.id],
      ),
    ).toHaveLength(0);
  } finally {
    await pool.query(
      `alter table private.outbox drop constraint if exists ${constraint}`,
    );
  }
  expect((await change(p, "remove")).status).toBe(200);
  expect(await events(p)).toHaveLength(1);
});
it("keeps private receipts immutable to runtime and exposes only the subject's safe export", async () => {
  const p = await fixture();
  expect((await change(p, "remove")).status).toBe(200);
  const [e] = await events(p);
  expect((await runtime.query("select current_user name")).rows[0].name).toBe(
    "pitchside_api",
  );
  expect(
    (
      await runtime.query(
        "select id from private.conversation_access_changes where id=$1",
        [e.metadata.access_change_id],
      )
    ).rows,
  ).toHaveLength(1);
  for (const sql of [
    "delete from private.conversation_access_changes",
    "update private.conversation_access_changes set lost=0",
  ])
    await expect(runtime.query(sql)).rejects.toMatchObject({ code: "42501" });
  expect(
    await one(
      pool,
      "select has_schema_privilege('authenticated','private','usage') and has_table_privilege('authenticated','private.conversation_access_changes','select') allowed",
    ),
  ).toEqual({ allowed: false });
  const exported = await buildAccountExport(pool, f.people.admin.id);
  const receipts = JSON.parse(exported.payload).sections
    .conversation_access_changes;
  expect(
    receipts.find((r: any) => r.id === e.metadata.access_change_id),
  ).toMatchObject({ gained: 0, lost: 2 });
  expect(JSON.stringify(receipts)).not.toContain(p.o.id);
  expect(JSON.stringify(receipts)).not.toContain(f.people.requester.id);
});
