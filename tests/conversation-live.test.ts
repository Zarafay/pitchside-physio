import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, afterEach, it, expect, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import { createConversationLiveStore } from "../apps/api/src/conversation-live-store.ts";
import { createConversationLiveRuntime } from "../apps/api/src/conversation-live-runtime.ts";
import {
  connectConversation,
  type ConversationSocket,
} from "../packages/contracts/src/conversation-live.ts";
import { lockOrganisation } from "../apps/api/src/organisation-lock.ts";
import { structuredMessages } from "../apps/api/src/domain.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { cleanupAccessReceiptFixtures } from "./helpers/access-receipt-cleanup.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";

const runtime = runtimePool(),
  store = createConversationLiveStore(runtime);
let f: RefundFixture, g: RefundFixture;
const threads: string[] = [],
  orgs: string[] = [],
  leases: string[] = [];
const clients = new Set<WebSocket>();
const claim = (person: any) =>
  JSON.parse(Buffer.from(person.token.split(".")[1], "base64url").toString());
const binding = (person: any, thread: string) => ({
  user_id: person.id,
  session_id: claim(person).session_id,
  conversation_id: thread,
  mfa_verified: claim(person).aal === "aal2",
  credential_expires: new Date(claim(person).exp * 1000),
});
beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
  g = await createRefundFixture();
  await vi.waitFor(async () => {
    const health = await fetch("http://127.0.0.1:4100/api/health").then((r) =>
      r.json(),
    );
    expect(health.realtime?.ready).toBe(true);
  });
}, 65000);
afterEach(async () => {
  for (const client of clients) client.close();
  await vi.waitFor(
    () => {
      expect([...clients].every((c) => c.readyState === WebSocket.CLOSED)).toBe(
        true,
      );
    },
    { timeout: 4000 },
  );
  clients.clear();
});
afterAll(async () => {
  for (const client of clients) client.terminate();
  await pool.query(
    "delete from private.conversation_live_connections where id=any($1::uuid[])",
    [leases],
  );
  const receipts = await rows(
    pool,
    "select id from private.conversation_access_changes where organisation_id=any($1::uuid[])",
    [orgs],
  );
  await cleanupAccessReceiptFixtures(receipts.map((r) => r.id));
  const staffReceipts = f?.people.admin
    ? await rows(
        pool,
        "select id from private.staff_access_changes where user_id=$1",
        [f.people.admin.id],
      )
    : [];
  if (f?.people.admin) {
    await pool.query(
      "delete from private.staff_access_changes where user_id=$1",
      [f.people.admin.id],
    );
    await pool.query("delete from private.staff_access where user_id=$1", [
      f.people.admin.id,
    ]);
  }
  if (f)
    await cleanupRefundFixture(f, {
      organisations: orgs,
      resources: [...threads, ...staffReceipts.map((r) => r.id)],
    });
  if (g) await cleanupRefundFixture(g);
  await runtime.end();
  await pool.end();
});
async function api(
  path: string,
  person: any = f.people.requester,
  body?: any,
  origin?: string,
) {
  const response = await fetch("http://127.0.0.1:4100/api" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(person ? { authorization: `Bearer ${person.token}` } : {}),
      ...(origin ? { origin } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, data: await response.json() };
}
async function fixture(organisation = false, support = false) {
  let org: string | null = null;
  if (organisation) {
    org = (await one(
      pool,
      "insert into public.organisations(name,county) values('Synthetic live team','Dublin') returning id",
    ))!.id;
    orgs.push(org!);
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner'),($1,$3,'manager')",
      [org, f.people.requester.id, g.people.requester.id],
    );
  }
  const job = await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,arrival_at,ends_at)
    values($1,$1,$2,'Synthetic live conversation','Rugby','Dublin','Synthetic venue',now()+interval '90 days',now()+interval '90 days',now()+interval '90 days 2 hours') returning id`,
    [f.people.requester.id, org],
  );
  f.jobs.push(job!.id);
  const thread = (await one(
    pool,
    "insert into public.conversations(job_id,kind) values($1,'fixture') returning id",
    [job!.id],
  ))!.id;
  threads.push(thread);
  await pool.query(
    "insert into public.conversation_members(conversation_id,user_id,access_kind) values($1,$2,$4),($1,$3,'candidate')",
    [
      thread,
      f.people.requester.id,
      f.people.practitioner.id,
      organisation ? "organisation_staff" : "participant",
    ],
  );
  if (support)
    await pool.query(
      "insert into public.conversation_members(conversation_id,user_id,access_kind) values($1,$2,'support_staff')",
      [thread, f.people.admin.id],
    );
  return { thread, org };
}
async function ticket(
  thread: string,
  person = f.people.requester,
  origin?: string,
) {
  const r = await api(
    `/v1/conversations/${thread}/live-ticket`,
    person,
    {},
    origin,
  );
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  return r.data.ticket as string;
}
async function socket(ticketValue: string, origin?: string) {
  const client = new WebSocket("ws://127.0.0.1:4100/api/live/conversation", {
    ...(origin ? { origin } : {}),
    perMessageDeflate: false,
  });
  clients.add(client);
  const frames: string[] = [];
  let code: number | undefined;
  client.on("error", () => {});
  client.on("message", (data) => {
    frames.push(data.toString());
    if (data.toString() === '{"type":"heartbeat"}')
      client.send('{"type":"pong"}');
  });
  client.on("close", (value) => {
    code = value;
  });
  await new Promise<void>((resolve, reject) => {
    client.once("open", resolve);
    client.once("error", reject);
  });
  client.send(JSON.stringify({ type: "subscribe", ticket: ticketValue }));
  return { client, frames, code: () => code };
}
async function ready(thread: string, person = f.people.requester) {
  const live = await socket(await ticket(thread, person));
  await expect.poll(() => live.frames.includes('{"type":"ready"}')).toBe(true);
  return live;
}
async function directLease(
  thread: string,
  person = f.people.requester,
  ip = "fixture-" + randomUUID(),
) {
  const cap = await store.issue(binding(person, thread), "native");
  const id = await store.reserve(ip, "native");
  leases.push(id);
  expect(await store.redeem(id, cap.ticket)).not.toBeNull();
  return id;
}

it("delivers committed invalidation to two authorized clients without carrying message content", async () => {
  const { thread } = await fixture();
  const a = await ready(thread),
    b = await ready(thread, f.people.practitioner);
  const posted = await api(
    `/v1/conversations/${thread}/messages`,
    f.people.requester,
    { body: structuredMessages[0], client_message_id: randomUUID() },
  );
  expect(posted.status).toBe(201);
  await expect
    .poll(() => [a, b].every((x) => x.frames.includes('{"type":"invalidate"}')))
    .toBe(true);
  const history = await api(
    `/v1/conversations/${thread}/messages`,
    f.people.practitioner,
  );
  expect(history.data.messages.some((m: any) => m.id === posted.data.id)).toBe(
    true,
  );
  expect(
    a.frames.every((x) =>
      ["ready", "invalidate", "heartbeat"].some(
        (type) => x === JSON.stringify({ type }),
      ),
    ),
  ).toBe(true);
  expect(a.frames.join()).not.toContain(posted.data.id);
});

it("keeps pending text and its invalidation private to the author until moderation release", async () => {
  const { thread } = await fixture();
  const a = await ready(thread),
    b = await ready(thread, f.people.practitioner);
  const posted = await api(
    `/v1/conversations/${thread}/messages`,
    f.people.requester,
    {
      body: "PRIVATE pending conversation text",
      client_message_id: randomUUID(),
    },
  );
  expect(posted.status).toBe(201);
  expect(posted.data.status).toBe("pending");
  await expect
    .poll(() => a.frames.includes('{"type":"invalidate"}'))
    .toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(b.frames).toEqual(['{"type":"ready"}']);
  expect(
    (await api(`/v1/conversations/${thread}/messages`, f.people.practitioner))
      .data.messages,
  ).toHaveLength(0);
  await pool.query(
    "update public.messages set status='released',released_at=clock_timestamp() where id=$1",
    [posted.data.id],
  );
  await expect
    .poll(() => b.frames.includes('{"type":"invalidate"}'))
    .toBe(true);
});

it("requires current membership for tickets, rejects extra fields and denies AAL1 staff", async () => {
  const { thread } = await fixture(false, true);
  expect(
    (await api(`/v1/conversations/${thread}/live-ticket`, null, {})).status,
  ).toBe(401);
  expect(
    (
      await api(
        `/v1/conversations/${thread}/live-ticket`,
        g.people.requester,
        {},
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await api(
        `/v1/conversations/${thread}/live-ticket`,
        f.people.password,
        {},
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await api(`/v1/conversations/${thread}/live-ticket`, f.people.requester, {
        user_id: g.people.requester.id,
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await api(
        `/v1/conversations/${randomUUID()}/live-ticket`,
        f.people.requester,
        {},
      )
    ).status,
  ).toBe(404);
});

it("binds cookie-backed chat requests to the tab session, including another login to the same account", async () => {
  const { thread } = await fixture();
  const original = claim(f.people.requester).session_id;
  const me = await api("/v1/me");
  expect(me.data.session_id).toBe(original);
  const login = await createAuthClient().auth.signInWithPassword({
    email: f.people.requester.email,
    password: localDemoPassword(),
  });
  expect(login.error).toBeNull();
  const next = login.data.session!.access_token;
  for (const token of [next, g.people.requester.token]) {
    for (const route of ["live-ticket", "messages"]) {
      const result = await fetch(
        `http://127.0.0.1:4100/api/v1/conversations/${thread}/${route}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: `ps_access=${token}`,
            "x-pitchside-session": original,
          },
          body: JSON.stringify(
            route === "live-ticket"
              ? {}
              : {
                  body: structuredMessages[0],
                  client_message_id: randomUUID(),
                },
          ),
        },
      );
      expect(result.status).toBe(412);
    }
  }
  expect(
    (await one(
      pool,
      "select count(*)::int n from public.messages where conversation_id=$1",
      [thread],
    ))!.n,
  ).toBe(0);
});

it("binds capabilities to one connection and exact origin", async () => {
  const { thread } = await fixture();
  const cap = await ticket(thread, f.people.requester, "http://localhost:8088");
  const wrong = await socket(cap, "http://localhost:3008");
  await expect.poll(wrong.code).toBe(4403);
  const good = await socket(cap, "http://localhost:8088");
  await expect.poll(() => good.frames.includes('{"type":"ready"}')).toBe(true);
  const replay = await socket(cap, "http://localhost:8088");
  await expect.poll(replay.code).toBe(4403);
  expect(replay.frames).toHaveLength(0);
});

it("notifies the author when an authorized reader acknowledges a released message", async () => {
  const { thread } = await fixture();
  const sent = await api(
    `/v1/conversations/${thread}/messages`,
    f.people.requester,
    { body: structuredMessages[0], client_message_id: randomUUID() },
  );
  expect(sent.status).toBe(201);
  const author = await ready(thread);
  const read = await api(
    `/v1/conversations/${thread}/read`,
    f.people.practitioner,
    { message_ids: [sent.data.id] },
  );
  expect(read.status).toBe(200);
  await expect
    .poll(() => author.frames.includes('{"type":"invalidate"}'))
    .toBe(true);
  expect(author.frames.join()).not.toContain(sent.data.id);
  expect(
    (await one(
      pool,
      "select count(*)::int n from private.message_reads where message_id=$1 and user_id=$2",
      [sent.data.id, f.people.practitioner.id],
    ))!.n,
  ).toBe(1);
});

it("revokes an assigned support reader through the actual departmental permission endpoint", async () => {
  const { thread } = await fixture(false, true);
  const person = f.people.admin;
  try {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      person.id,
    ]);
    await pool.query(
      "insert into private.staff_access(user_id,permissions,revision) values($1,array['support'],1)",
      [person.id],
    );
    const support = await ready(thread, person);
    const removed = await api(`/v1/admin/staff/${person.id}`, g.people.admin, {
      expected_revision: 1,
      permissions: [],
      reason: "access_removed",
    });
    expect(removed.status, JSON.stringify(removed.data)).toBe(200);
    await expect.poll(support.code).toBe(4403);
    expect(
      (await api(`/v1/conversations/${thread}/live-ticket`, person, {})).status,
    ).toBe(404);
    expect(support.frames).toEqual(['{"type":"ready"}']);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      person.id,
    ]);
  }
});

it("revokes current MFA-factor and closing-account access on already-open streams", async () => {
  const { thread } = await fixture(false, true);
  const factor = (await one(
    pool,
    "select factor_id from auth.sessions where id=$1",
    [claim(f.people.admin).session_id],
  ))!.factor_id;
  try {
    const admin = await ready(thread, f.people.admin);
    await pool.query(
      "update auth.mfa_factors set status='unverified' where id=$1",
      [factor],
    );
    await expect.poll(admin.code).toBe(4403);
    const requester = await ready(thread);
    await pool.query(
      "update public.profiles set account_state='closing' where id=$1",
      [f.people.requester.id],
    );
    await expect.poll(requester.code).toBe(4403);
    expect(
      (
        await api(
          `/v1/conversations/${thread}/live-ticket`,
          f.people.requester,
          {},
        )
      ).status,
    ).toBe(403);
  } finally {
    await pool.query(
      "update auth.mfa_factors set status='verified' where id=$1",
      [factor],
    );
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [f.people.requester.id],
    );
  }
});

it("closes a removed manager while an explicit candidate keeps their own thread", async () => {
  const { thread, org } = await fixture(true);
  const manager = await ready(thread, g.people.requester),
    candidate = await ready(thread, f.people.practitioner);
  const removed = await api(
    `/v1/organisations/${org}/members/${g.people.requester.id}`,
    f.people.requester,
    { role: "remove" },
  );
  expect(removed.status, JSON.stringify(removed.data)).toBe(200);
  await expect.poll(manager.code).toBe(4403);
  expect(
    (await api(`/v1/conversations/${thread}/messages`, g.people.requester))
      .status,
  ).toBe(404);
  const sent = await api(
    `/v1/conversations/${thread}/messages`,
    f.people.requester,
    { body: structuredMessages[0], client_message_id: randomUUID() },
  );
  expect(sent.status).toBe(201);
  await expect
    .poll(() => candidate.frames.includes('{"type":"invalidate"}'))
    .toBe(true);
  expect(manager.frames).toEqual(['{"type":"ready"}']);
});

it("revoked Auth session closes an existing socket and cannot obtain another capability", async () => {
  const { thread } = await fixture();
  const login = await createAuthClient().auth.signInWithPassword({
    email: f.people.requester.email,
    password: localDemoPassword(),
  });
  expect(login.error).toBeNull();
  const person = {
    ...f.people.requester,
    token: login.data.session!.access_token,
  };
  const live = await ready(thread, person);
  await pool.query("delete from auth.sessions where id=$1", [
    claim(person).session_id,
  ]);
  await expect.poll(live.code).toBe(4403);
  expect(
    (await api(`/v1/conversations/${thread}/live-ticket`, person, {})).status,
  ).toBe(401);
});

it("current MFA downgrade and suspension stop previously authorized streams", async () => {
  const { thread } = await fixture(false, true),
    sid = claim(f.people.admin).session_id;
  const admin = await ready(thread, f.people.admin);
  try {
    await pool.query("update auth.sessions set aal='aal1' where id=$1", [sid]);
    await expect.poll(admin.code).toBe(4403);
  } finally {
    await pool.query("update auth.sessions set aal='aal2' where id=$1", [sid]);
  }
  const requester = await ready(thread);
  try {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [f.people.requester.id],
    );
    await expect.poll(requester.code).toBe(4403);
    expect(
      (
        await api(
          `/v1/conversations/${thread}/live-ticket`,
          f.people.requester,
          {},
        )
      ).status,
    ).toBe(403);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
});

it("serializes manager revocation before enqueue using the organisation lock", async () => {
  const { thread, org } = await fixture(true);
  const id = await directLease(thread, g.people.requester);
  const held = await pool.connect();
  let work: Promise<boolean> | undefined;
  let enqueued = false;
  try {
    await held.query("begin");
    await lockOrganisation(held, org);
    const pid = (await held.query("select pg_backend_pid() pid")).rows[0].pid;
    work = store.withAccess(id, () => {
      enqueued = true;
    });
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
            [pid],
          )),
        { timeout: 1500, interval: 20 },
      )
      .toBe(true);
    await held.query(
      "delete from public.memberships where organisation_id=$1 and user_id=$2",
      [org, g.people.requester.id],
    );
    await held.query("commit");
    expect(await work).toBe(false);
    expect(enqueued).toBe(false);
  } finally {
    await held.query("rollback");
    held.release();
    if (work) await work;
    await store.release(id);
  }
});

it("coordinates account connection caps across separate store instances", async () => {
  const { thread } = await fixture();
  const second = createConversationLiveStore(runtime);
  const ids: string[] = [];
  try {
    for (let i = 0; i < 4; i++) ids.push(await directLease(thread));
    const cap = await second.issue(
      binding(f.people.requester, thread),
      "native",
    );
    const fifth = await second.reserve("fixture-" + randomUUID(), "native");
    leases.push(fifth);
    expect(await second.redeem(fifth, cap.ticket)).toBeNull();
    await store.release(ids.pop()!);
    expect(await second.redeem(fifth, cap.ticket)).not.toBeNull();
    ids.push(fifth);
  } finally {
    await Promise.all(ids.map((id) => store.release(id)));
  }
});

it("expired or closed leases never enqueue and runtime cannot rebind an established identity", async () => {
  const { thread } = await fixture();
  const id = await directLease(thread);
  await expect(
    runtime.query(
      "update private.conversation_live_connections set user_id=$2 where id=$1",
      [id, g.people.requester.id],
    ),
  ).rejects.toThrow("immutable");
  await pool.query(
    "update private.conversation_live_connections set expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [id],
  );
  let sent = false;
  expect(
    await store.withAccess(id, () => {
      sent = true;
    }),
  ).toBe(false);
  expect(sent).toBe(false);
  await store.release(id);
  await expect(
    runtime.query(
      "update private.conversation_live_connections set closed_at=null where id=$1",
      [id],
    ),
  ).rejects.toThrow("immutable");
});

it("denies public roles direct capability/lease access and Auth fencing execution", async () => {
  for (const role of ["anon", "authenticated", "supabase_auth_admin"]) {
    const privileges = await one(
      pool,
      `select has_table_privilege($1,'private.conversation_live_tickets','SELECT') tickets,
      has_table_privilege($1,'private.conversation_live_connections','SELECT') leases,
      has_function_privilege($1,'private.lock_conversation_live_session(uuid,uuid,boolean)','EXECUTE') fence`,
      [role],
    );
    expect(privileges).toEqual({ tickets: false, leases: false, fence: false });
  }
  expect((await one(runtime, "select current_user role"))!.role).toBe(
    "pitchside_api",
  );
});

it("redeems a capability exactly once under concurrent connections and refuses runtime ticket edits", async () => {
  const { thread } = await fixture();
  const cap = await store.issue(binding(f.people.requester, thread), "native");
  const hash = createHash("sha256").update(cap.ticket).digest("hex");
  await expect(
    runtime.query(
      "update private.conversation_live_tickets set token_hash=token_hash where token_hash=$1",
      [hash],
    ),
  ).rejects.toThrow("immutable");
  const ids = await Promise.all(
    [0, 1].map(() => store.reserve("fixture-" + randomUUID(), "native")),
  );
  leases.push(...ids);
  try {
    const redeemed = await Promise.all(
      ids.map((id) => store.redeem(id, cap.ticket)),
    );
    expect(redeemed.filter(Boolean)).toHaveLength(1);
    expect(
      await one(
        pool,
        "select token_hash from private.conversation_live_tickets where token_hash=$1",
        [hash],
      ),
    ).toBeUndefined();
  } finally {
    await Promise.all(ids.map((id) => store.release(id)));
  }
});

it("checks credential expiry after waiting for a concurrent conversation lock", async () => {
  const { thread } = await fixture();
  const cap = await store.issue(
    {
      ...binding(f.people.requester, thread),
      credential_expires: new Date(Date.now() + 1000),
    },
    "native",
  );
  const id = await store.reserve("fixture-" + randomUUID(), "native");
  leases.push(id);
  const held = await pool.connect();
  let redemption: Promise<unknown> | undefined;
  try {
    await held.query("begin");
    await held.query(
      "select id from public.conversations where id=$1 for update",
      [thread],
    );
    redemption = store.redeem(id, cap.ticket);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await held.query("commit");
    expect(await redemption).toBeNull();
    let enqueued = false;
    expect(
      await store.withAccess(id, () => {
        enqueued = true;
      }),
    ).toBe(false);
    expect(enqueued).toBe(false);
  } finally {
    await held.query("rollback");
    held.release();
    if (redemption) await redemption;
    await store.release(id);
  }
});

it("rejects an enqueue waiting behind a committed Auth-session deletion", async () => {
  const { thread } = await fixture();
  const login = await createAuthClient().auth.signInWithPassword({
    email: f.people.requester.email,
    password: localDemoPassword(),
  });
  expect(login.error).toBeNull();
  const person = {
    ...f.people.requester,
    token: login.data.session!.access_token,
  };
  const id = await directLease(thread, person);
  const held = await pool.connect();
  let work: Promise<boolean> | undefined,
    enqueued = false;
  try {
    await held.query("begin");
    await held.query("delete from auth.sessions where id=$1", [
      claim(person).session_id,
    ]);
    const pid = (await held.query("select pg_backend_pid() pid")).rows[0].pid;
    work = store.withAccess(id, () => {
      enqueued = true;
    });
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
            [pid],
          )),
        { timeout: 1500, interval: 20 },
      )
      .toBe(true);
    await held.query("commit");
    expect(await work).toBe(false);
    expect(enqueued).toBe(false);
  } finally {
    await held.query("rollback");
    held.release();
    if (work) await work;
    await store.release(id);
  }
});

it("bounds anonymous reservations per IP across store instances and recovers a released slot", async () => {
  const ip = "fixture-" + randomUUID(),
    ids: string[] = [];
  const second = createConversationLiveStore(runtime);
  try {
    for (let i = 0; i < 24; i++) ids.push(await store.reserve(ip, "native"));
    await expect(second.reserve(ip, "native")).rejects.toMatchObject({
      status: 429,
    });
    await store.release(ids[0]);
    ids.push(await second.reserve(ip, "native"));
  } finally {
    leases.push(...ids);
    await Promise.all(ids.map((id) => store.release(id)));
  }
});

it("closes on listener loss and the shared client refetches a missed committed update after reconnect", async () => {
  const { thread } = await fixture();
  // Own a separate listener and HTTP server; never disrupt the retained API.
  const listenerPool = runtimePool();
  const probe = await listenerPool.connect();
  const pid = (await probe.query("select pg_backend_pid() pid")).rows[0].pid;
  probe.release();
  const http = createServer();
  const live = createConversationLiveRuntime(http, store, listenerPool);
  let dispose: (() => void) | undefined;
  const states: string[] = [],
    histories: any[] = [],
    errors: unknown[] = [];
  try {
    await live.start();
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const port = (http.address() as { port: number }).port;
    dispose = connectConversation({
      ticket: () => store.issue(binding(f.people.requester, thread), "native"),
      socket: () => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/api/live/conversation`,
        );
        ws.on("error", () => {});
        return ws as unknown as ConversationSocket;
      },
      state: (value) => states.push(value),
      invalidate: () => {
        void api(`/v1/conversations/${thread}/messages`)
          .then((r) => histories.push(r))
          .catch((e) => errors.push(e));
      },
      random: () => 0,
    });
    await expect.poll(() => histories.length).toBe(1);
    await pool.query("select pg_terminate_backend($1)", [pid]);
    await expect.poll(() => states.includes("reconnecting")).toBe(true);
    const sent = await api(
      `/v1/conversations/${thread}/messages`,
      f.people.requester,
      { body: structuredMessages[0], client_message_id: randomUUID() },
    );
    expect(sent.status).toBe(201);
    await expect
      .poll(
        () =>
          histories.some((r) =>
            r.data?.messages?.some((m: any) => m.id === sent.data.id),
          ),
        { timeout: 5000 },
      )
      .toBe(true);
    expect(
      states.filter((s) => s === "connected").length,
    ).toBeGreaterThanOrEqual(2);
    expect(errors).toEqual([]);
    expect(live.status().ready).toBe(true);
  } finally {
    dispose?.();
    await live.stop();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await listenerPool.end();
  }
}, 10000);
