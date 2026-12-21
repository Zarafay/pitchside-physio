import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  openAccountSupport,
  changeSupportCase,
  readSupportCase,
  supportCaseContext,
} from "../apps/api/src/support-cases.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { submitContact } from "../apps/api/src/public-contact.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { deletionHolds } from "../apps/api/src/deletion-requests.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
let f: RefundFixture, g: RefundFixture;
const refs: string[] = [],
  contacts: string[] = [],
  rateKeys: string[] = [];
const runtime = runtimePool();
beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
  g = await createRefundFixture();
}, 65000);
afterAll(async () => {
  await pool.query(
    "delete from public.messages where conversation_id=any($1::uuid[])",
    [refs],
  );
  await pool.query(
    "delete from public.conversations where id=any($1::uuid[])",
    [refs],
  );
  if (f) await cleanupRefundFixture(f, { resources: refs });
  if (g) await cleanupRefundFixture(g);
  await pool.query(
    "delete from private.support_contacts where id=any($1::uuid[])",
    [contacts],
  );
  await pool.query(
    "delete from private.rate_limit_buckets where key_hash=any($1::text[])",
    [rateKeys],
  );
  await runtime.end();
  await pool.end();
});
const actor = (name = "admin", fixture = f) => ({
  ...fixture.people[name],
  mfa_verified: name === "admin",
});
async function newCase(who = "requester") {
  const c = await transaction((db) =>
    openAccountSupport(
      db,
      actor(who),
      "PRIVATE original support message for local testing",
      randomUUID(),
    ),
  );
  refs.push(c.id);
  return c.case_id;
}
const command = (id: string, v: any, u = actor()) =>
  transaction((db) =>
    changeSupportCase(db, id, u, {
      reason: "PRIVATE internal review reason",
      ...v,
    }),
  );
const assign = (version: number, uid = f.people.admin.id) => ({
  action: "assign",
  expected_version: version,
  assigned_to: uid,
});
const status = (version: number, value: string) => ({
  action: "status",
  expected_version: version,
  status: value,
});
async function api(path: string, who = "requester", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${f.people[who].token}`,
      "Content-Type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
const event = (id: string, version: number) =>
  one(
    pool,
    "select * from private.outbox where resource_type='support_case' and resource_id=$1 and metadata->>'case_version'=$2",
    [id, String(version)],
  );
it("paginates private staff history and requester-only status history with reader-bound cursors", async () => {
  const id = await newCase();
  await command(id, assign(1));
  for (let version = 2; version < 30; version++)
    await command(
      id,
      status(version, version % 2 === 0 ? "in_progress" : "open"),
    );
  const staff = await api(`/support-cases/${id}/history`, "admin");
  expect(staff.status).toBe(200);
  expect(staff.data.total).toBe(29);
  expect(staff.data.items[0]).toMatchObject({
    action: "status",
    reason: "PRIVATE internal review reason",
    actor_id: f.people.admin.id,
    version: 30,
  });
  const first = await api(`/support-cases/${id}/history`);
  expect(first.data.total).toBe(28);
  expect(first.data.items).toHaveLength(25);
  for (const e of first.data.items)
    expect(Object.keys(e).sort()).toEqual([
      "created_at",
      "id",
      "status",
      "version",
    ]);
  const older = await api(
    `/support-cases/${id}/history?after=${first.data.next_cursor}`,
  );
  expect(older.data.items).toHaveLength(3);
  expect(
    new Set([...first.data.items, ...older.data.items].map((x: any) => x.id))
      .size,
  ).toBe(28);
  const newer = await api(
    `/support-cases/${id}/history?before=${older.data.previous_cursor}`,
  );
  expect(newer.data.items).toEqual(first.data.items);
  expect(
    (await api(`/support-cases/${id}/history?after=${staff.data.next_cursor}`))
      .status,
  ).toBe(400);
  expect(
    (await api(`/support-cases/${id}/history`, "practitioner")).status,
  ).toBe(404);
  expect((await api(`/support-cases/${id}/history`, "password")).status).toBe(
    403,
  );
  const second = await newCase();
  expect(
    (
      await api(
        `/support-cases/${second}/history?after=${first.data.next_cursor}`,
      )
    ).status,
  ).toBe(400);
  await pool.query(
    "delete from public.conversation_members where conversation_id=$1 and user_id=$2",
    [id, f.people.requester.id],
  );
  expect((await api(`/support-cases/${id}/history`)).status).toBe(404);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect((await api(`/support-cases/${id}/history`, "admin")).status).toBe(
      404,
    );
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("exports only the requester's case/status records, never assignment, private reasons or staff identity", async () => {
  const id = await newCase(),
    other = await newCase("practitioner");
  await command(id, assign(1));
  await command(id, status(2, "in_progress"));
  await command(other, status(1, "in_progress"));
  const { sections } = JSON.parse(
    (await buildAccountExport(pool, f.people.requester.id)).payload,
  );
  expect(sections.support_cases.some((x: any) => x.id === id)).toBe(true);
  expect(sections.support_cases.some((x: any) => x.id === other)).toBe(false);
  const history = sections.support_status_history.filter(
    (x: any) => x.case_id === id,
  );
  expect(history).toHaveLength(1);
  expect(Object.keys(history[0]).sort()).toEqual([
    "case_id",
    "created_at",
    "id",
    "status",
    "version",
  ]);
  expect(history[0]).toMatchObject({ status: "in_progress", version: 3 });
  const serialized = JSON.stringify([
    sections.support_cases,
    sections.support_status_history,
  ]);
  expect(serialized).not.toContain("PRIVATE");
  expect(serialized).not.toContain(f.people.admin.id);
  expect(serialized).not.toContain("intake_hash");
  expect(serialized).not.toContain("event_id");
  const adminExport = JSON.parse(
    (await buildAccountExport(pool, f.people.admin.id)).payload,
  );
  expect(adminExport.sections.support_cases).toEqual([]);
  expect(adminExport.sections.support_status_history).toEqual([]);
});
it("requires handover of open assigned support cases before administrator closure", async () => {
  const before = (await deletionHolds(pool, g.people.admin.id)).counts
    .assigned_support_cases;
  const id = await newCase();
  await command(id, assign(1, g.people.admin.id));
  expect(
    (await deletionHolds(pool, g.people.admin.id)).counts
      .assigned_support_cases,
  ).toBe(before + 1);
  await command(id, assign(2));
  expect(
    (await deletionHolds(pool, g.people.admin.id)).counts
      .assigned_support_cases,
  ).toBe(before);
  await command(id, assign(3, g.people.admin.id));
  await command(id, status(4, "resolved"));
  expect(
    (await deletionHolds(pool, g.people.admin.id)).counts
      .assigned_support_cases,
  ).toBe(before);
});
it("creates a signed-in support case once across HTTP retries and prevents changed-payload replay", async () => {
  const v = {
    body: "PRIVATE signed-in support enquiry for testing",
    request_id: randomUUID(),
  };
  const rs = await Promise.all([
    api("/support", "requester", v),
    api("/support", "requester", v),
  ]);
  expect(rs.map((r) => r.status)).toEqual([200, 200]);
  expect(rs[0].data).toEqual(rs[1].data);
  refs.push(rs[0].data.id);
  expect(
    (
      await api("/support", "requester", {
        ...v,
        body: "Changed signed-in enquiry",
      })
    ).status,
  ).toBe(409);
  expect((await api("/support", "practitioner", v)).status).toBe(409);
  expect(
    await rows(
      pool,
      "select id from public.messages where conversation_id=$1",
      [rs[0].data.id],
    ),
  ).toHaveLength(1);
  expect(
    (await api(`/support-cases/${rs[0].data.case_id}`)).data,
  ).toMatchObject({ status: "open", version: 1, can_manage: false });
});
it("enforces requester isolation and real MFA admin routes, including current assignee lookup", async () => {
  const id = await newCase();
  expect((await api(`/support-cases/${id}`, "practitioner")).status).toBe(404);
  expect((await api("/admin/support-assignees", "requester")).status).toBe(403);
  expect(
    (await api(`/admin/support-cases/${id}`, "password", assign(1))).status,
  ).toBe(403);
  const names = await api("/admin/support-assignees", "admin");
  expect(names.status).toBe(200);
  expect(names.data.items.some((p: any) => p.id === g.people.admin.id)).toBe(
    true,
  );
  const changed = await api(`/admin/support-cases/${id}`, "admin", {
    ...assign(1),
    reason: "API assignment review reason",
  });
  expect(changed.status).toBe(200);
  expect(changed.data.case.version).toBe(2);
});
it("serializes assignment races, replays exact commands once and suppresses old-assignee email after reassignment", async () => {
  const id = await newCase();
  const outcomes = await Promise.allSettled([
    command(id, assign(1)),
    command(id, assign(1, g.people.admin.id)),
  ]);
  expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(outcomes.filter((x) => x.status === "rejected")).toHaveLength(1);
  const c = await one(pool, "select * from private.support_cases where id=$1", [
    id,
  ]);
  expect((await command(id, assign(1, c.assigned_to))).replayed).toBe(true);
  const e = await event(id, 2);
  const cap = await waitForNotificationCapture(e.id, c.assigned_to);
  const d = {
    event_id: e.id,
    user_id: c.assigned_to,
    email:
      c.assigned_to === f.people.admin.id
        ? f.people.admin.email
        : g.people.admin.email,
    category: "SERVICE",
    account_state: "active",
  };
  expect(await canReceive(pool, d, "email")).toBe(true);
  const next =
    c.assigned_to === f.people.admin.id ? g.people.admin.id : f.people.admin.id;
  await command(id, assign(2, next));
  expect(await canReceive(pool, d, "email")).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(false);
  expect(
    await supportCaseContext(
      pool,
      { ...e, actor_id: randomUUID() },
      c.assigned_to,
    ),
  ).toBeNull();
  expect(cap.delivery.href).toBe(`/support-cases?id=${id}`);
  expect(mobileNotificationRoute(cap.delivery.href)).toBe(
    `/support-cases?id=${id}`,
  );
  expect(
    await rows(
      pool,
      "select id from private.support_case_transitions where case_id=$1",
      [id],
    ),
  ).toHaveLength(2);
});
it("publishes status without internal reasons or original messages and keeps unrelated users out", async () => {
  const id = await newCase();
  await command(id, status(1, "in_progress"));
  const e = await event(id, 2),
    cap = await waitForNotificationCapture(e.id, f.people.requester.id);
  const mail = await (
    await fetch(`http://127.0.0.1:55424/api/v1/message/${cap.captureId}`)
  ).json();
  expect(JSON.stringify(mail)).not.toContain("PRIVATE");
  expect(JSON.stringify(e)).not.toContain("PRIVATE");
  const projection = await readSupportCase(pool, id, actor("requester"));
  expect(projection.status).toBe("in_progress");
  expect(projection).not.toHaveProperty("assigned_to");
  expect(projection).not.toHaveProperty("reason");
  expect(
    await supportCaseContext(pool, e, f.people.practitioner.id),
  ).toBeNull();
  await pool.query(
    "delete from public.conversation_members where conversation_id=$1 and user_id=$2",
    [id, f.people.requester.id],
  );
  expect(await supportCaseContext(pool, e, f.people.requester.id)).toBeNull();
  expect((await api(`/support-cases/${id}`)).status).toBe(404);
});
it("requires reopening resolved cases, rejects no-ops, stale versions and inactive assignees", async () => {
  const id = await newCase();
  await expect(
    command(id, assign(1, f.people.practitioner.id)),
  ).rejects.toMatchObject({ status: 409 });
  await command(id, status(1, "resolved"));
  await expect(command(id, assign(2))).rejects.toMatchObject({ status: 409 });
  await expect(command(id, status(2, "in_progress"))).rejects.toMatchObject({
    status: 409,
  });
  await expect(command(id, status(2, "resolved"))).rejects.toMatchObject({
    status: 409,
  });
  await command(id, status(2, "open"));
  await command(id, assign(3));
  await expect(
    command(id, status(1, "waiting_on_requester")),
  ).rejects.toMatchObject({ status: 409 });
});
it("keeps guest identity unlinked and never sends status mail to an unverified submitted address", async () => {
  const ip = `synthetic-${randomUUID()}`,
    email = f.people.requester.email;
  rateKeys.push(
    rateLimitKey(process.env.RATE_LIMIT_SECRET!, "contact:ip:v1", ip),
    rateLimitKey(process.env.RATE_LIMIT_SECRET!, "contact:email:v1", email),
  );
  const c = await submitContact(
    {
      request_id: randomUUID(),
      name: "Guest test",
      email,
      topic: "account",
      message: "PRIVATE guest enquiry for local testing",
      consent: true,
    },
    ip,
  );
  contacts.push(c.reference);
  refs.push(c.reference);
  await command(c.reference, status(1, "in_progress"));
  const e = await event(c.reference, 2);
  expect(e.recipient_ids).not.toContain(f.people.requester.id);
  expect((await api(`/support-cases/${c.reference}`)).status).toBe(404);
  await expect(
    command(c.reference, status(2, "waiting_on_requester")),
  ).rejects.toMatchObject({ status: 409 });
});
it("revocation denies stale admin commands, old notifications and direct authenticated RLS reads", async () => {
  const id = await newCase();
  await command(id, assign(1));
  const e = await event(id, 2),
    cap = await waitForNotificationCapture(e.id, f.people.admin.id);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect(await supportCaseContext(pool, e, f.people.admin.id)).toBeNull();
    await expect(command(id, status(2, "in_progress"))).rejects.toMatchObject({
      status: 403,
    });
    expect(
      (await api(`/notifications/${cap.delivery.notification_id}`, "admin"))
        .status,
    ).toBe(404);
    const r = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?id=eq.${cap.delivery.notification_id}`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${f.people.admin.token}`,
        },
      },
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([]);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("rolls back state and receipt when actual outbox persistence fails", async () => {
  const id = await newCase(),
    constraint = `support_fault_${randomUUID().replaceAll("-", "")}`;
  await pool.query(
    `alter table private.outbox add constraint ${constraint} check(event_type<>'support.case_assigned') not valid`,
  );
  try {
    await expect(command(id, assign(1))).rejects.toMatchObject({
      code: "23514",
    });
  } finally {
    await pool.query(
      `alter table private.outbox drop constraint ${constraint}`,
    );
  }
  expect(
    (
      await one(pool, "select version from private.support_cases where id=$1", [
        id,
      ])
    ).version,
  ).toBe(1);
  expect(await event(id, 2)).toBeUndefined();
  expect(
    await rows(
      pool,
      "select id from private.support_case_transitions where case_id=$1",
      [id],
    ),
  ).toHaveLength(0);
  await command(id, assign(1));
});
it("keeps transition receipts immutable for runtime and private to browser roles", async () => {
  const id = await newCase();
  await command(id, status(1, "in_progress"));
  expect((await runtime.query("select current_user role")).rows[0].role).toBe(
    "pitchside_api",
  );
  expect(
    (
      await runtime.query(
        "select id from private.support_case_transitions where case_id=$1",
        [id],
      )
    ).rows,
  ).toHaveLength(1);
  await expect(
    runtime.query(
      "update private.support_case_transitions set reason=$2 where case_id=$1",
      [id, "Forged internal reason"],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query(
      "delete from private.support_case_transitions where case_id=$1",
      [id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"])
    await transaction(async (db) => {
      await db.query(`set local role ${role}`);
      await expect(
        db.query("select id from private.support_cases"),
      ).rejects.toMatchObject({ code: "42501" });
    });
});
it("rechecks administrator authority after waiting for a conversation lock", async () => {
  const id = await newCase(),
    lock = await pool.connect();
  let pending: ReturnType<typeof api> | undefined;
  try {
    await lock.query("begin");
    const pid = (await lock.query("select pg_backend_pid() pid")).rows[0].pid;
    await lock.query(
      "select id from public.conversations where id=$1 for update",
      [id],
    );
    pending = api(`/admin/support-cases/${id}`, "admin", {
      ...assign(1),
      reason: "Lock race review reason",
    });
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where application_name='pitchside-runtime' and $1=any(pg_blocking_pids(pid)) and query='select id from public.conversations where id=$1 for update'",
            [pid],
          )),
        { timeout: 5000, interval: 30 },
      )
      .toBe(true);
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.admin.id,
    ]);
    await lock.query("commit");
    expect((await pending).status).toBe(403);
    expect(
      (
        await one(
          pool,
          "select version from private.support_cases where id=$1",
          [id],
        )
      ).version,
    ).toBe(1);
  } finally {
    await lock.query("rollback");
    lock.release();
    if (pending) await pending;
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("pages the full requester case list without duplicates and rejects another reader cursor", async () => {
  for (let i = 0; i < 27; i++) await newCase();
  const expected = (
    await rows(
      pool,
      "select c.id from private.support_cases c join public.conversation_members m on m.conversation_id=c.conversation_id and m.user_id=c.requester_id and m.access_kind='participant' where c.requester_id=$1",
      [f.people.requester.id],
    )
  )
    .map((c) => c.id)
    .sort();
  const first = await api("/support-cases");
  expect(first.status).toBe(200);
  expect(first.data.items).toHaveLength(25);
  expect(first.data.next_cursor).toBeTruthy();
  expect(first.data.items.every((c: any) => c.assigned_to === null)).toBe(true);
  expect(
    (
      await api(
        `/support-cases?after=${first.data.next_cursor}`,
        "practitioner",
      )
    ).status,
  ).toBe(400);
  const seen = first.data.items.map((c: any) => c.id);
  let next = first.data.next_cursor;
  while (next) {
    const p = await api(`/support-cases?after=${next}`);
    expect(p.status).toBe(200);
    seen.push(...p.data.items.map((c: any) => c.id));
    next = p.data.next_cursor;
  }
  expect(seen.sort()).toEqual(expected);
  expect(new Set(seen).size).toBe(seen.length);
});
