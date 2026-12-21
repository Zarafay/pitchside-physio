import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  submitContact,
  contactNoticeContext,
} from "../apps/api/src/public-contact.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
const runtime = runtimePool(),
  references: string[] = [],
  requests: string[] = [],
  keys: string[] = [];
let f: RefundFixture;
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  // Recover resources even when an assertion fails before the HTTP receipt is recorded.
  const accepted = await rows(
    pool,
    "select id from private.support_contacts where request_id=any($1::uuid[])",
    [requests],
  );
  references.push(...accepted.map((row) => row.id));
  if (f) await cleanupRefundFixture(f, { resources: references });
  await pool.query(
    "delete from private.support_contacts where request_id=any($1::uuid[])",
    [requests],
  );
  await pool.query(
    "delete from private.rate_limit_buckets where key_hash=any($1::text[])",
    [keys],
  );
  await runtime.end();
  await pool.end();
});
function input(extra: any = {}) {
  const v = {
    request_id: randomUUID(),
    name: "PRIVATE test sender",
    email: `contact-${randomUUID()}@example.test`,
    topic: "booking",
    message: "PRIVATE enquiry body <script>untrusted()</script>",
    consent: true,
    ...extra,
  };
  requests.push(v.request_id);
  keys.push(
    rateLimitKey(
      process.env.RATE_LIMIT_SECRET!,
      "contact:email:v1",
      v.email.toLowerCase(),
    ),
  );
  return v;
}
async function submit(v = input(), ip = `synthetic-${randomUUID()}`) {
  keys.push(rateLimitKey(process.env.RATE_LIMIT_SECRET!, "contact:ip:v1", ip));
  const r = await submitContact(v, ip);
  references.push(r.reference);
  return r;
}
async function api(path: string, who?: string, body?: any) {
  const r = await fetch(`http://127.0.0.1:4100/api/v1${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
const event = (id: string) =>
  one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='support.contact_received'",
    [id],
  );
it("accepts guest HTTP intake once under concurrent retries and captures admin-only safe email", async () => {
  const v = input();
  const rs = await Promise.all([
    api("/contact", undefined, v),
    api("/contact", undefined, v),
  ]);
  expect(rs.map((r) => r.status)).toEqual([201, 201]);
  expect(rs[0].data).toEqual(rs[1].data);
  references.push(rs[0].data.reference);
  expect(Object.keys(rs[0].data).sort()).toEqual(["reference", "status"]);
  const e = await event(rs[0].data.reference);
  expect(e.recipient_ids).toContain(f.people.admin.id);
  expect(e.recipient_ids).not.toContain(f.people.requester.id);
  expect(
    await rows(pool, "select id from private.outbox where resource_id=$1", [
      e.resource_id,
    ]),
  ).toHaveLength(1);
  const cap = await waitForNotificationCapture(e.id, f.people.admin.id);
  const mail = await (
    await fetch(`http://127.0.0.1:55424/api/v1/message/${cap.captureId}`)
  ).json();
  expect(JSON.stringify(mail)).not.toContain("PRIVATE");
  expect(JSON.stringify(mail)).not.toContain(v.email);
  expect(mobileNotificationRoute(cap.delivery.href)).toBe(
    `/support-cases?id=${e.resource_id}`,
  );
  const list = await api(`/admin/queues/contacts?q=${e.resource_id}`, "admin");
  expect(list.status).toBe(200);
  expect(list.data.items[0]).toMatchObject({
    name: v.name,
    email: v.email,
    message: v.message,
  });
  expect(list.data.items[0].request_hash).toBeUndefined();
  expect((await api(`/contact/${e.resource_id}`)).status).toBe(404);
  expect(
    (
      await api("/contact", undefined, {
        ...v,
        message: "Changed private message",
      })
    ).status,
  ).toBe(409);
});
it.each([undefined, "requester", "practitioner", "password"])(
  "denies private contact queue to %s",
  async (who) => {
    expect([401, 403]).toContain(
      (await api("/admin/queues/contacts", who)).status,
    );
  },
);
it("rejects invalid input, unconsented intake, honeypots, unknown fields and oversized messages without receipt/event", async () => {
  for (const extra of [
    { consent: false },
    { email: "bad" },
    { name: "x" },
    { message: "short" },
    { message: "x".repeat(4001) },
    { topic: "admin" },
    { is_admin: true },
    { website: "https://spam.test" },
  ]) {
    const v = input(extra);
    await expect(submit(v)).rejects.toBeTruthy();
    expect(
      await one(
        pool,
        "select id from private.support_contacts where request_id=$1",
        [v.request_id],
      ),
    ).toBeUndefined();
  }
});
it("preserves exact idempotency after the new-intake budget is exhausted; limits IP and normalized email independently", async () => {
  const ip = `synthetic-rate-${randomUUID()}`;
  let first: any, v: any;
  for (let i = 0; i < 5; i++) {
    const body = input();
    const r = await submit(body, ip);
    if (i === 0) {
      first = r;
      v = body;
    }
  }
  await expect(submit(input(), ip)).rejects.toMatchObject({ status: 429 });
  expect(await submit(v, ip)).toEqual(first);
  const email = `normalized-${randomUUID()}@example.test`;
  for (let i = 0; i < 3; i++)
    await submit(input({ email: i % 2 ? email.toUpperCase() : email }));
  await expect(
    submit(input({ email: email.toUpperCase() })),
  ).rejects.toMatchObject({ status: 429 });
});
it("requires current original administrator access at enqueue/delivery and hides receipts after revocation", async () => {
  const r = await submit(),
    e = await event(r.reference);
  const cap = await waitForNotificationCapture(e.id, f.people.admin.id);
  const d = {
    event_id: e.id,
    user_id: f.people.admin.id,
    email: f.people.admin.email,
    category: "SERVICE",
    account_state: "active",
    is_admin: true,
  };
  expect(await canReceive(pool, d)).toBe(true);
  for (const bad of [
    { ...e, actor_id: f.people.requester.id },
    { ...e, id: randomUUID() },
    { ...e, resource_type: "profile" },
    { ...e, recipient_ids: [] },
  ])
    expect(await contactNoticeContext(pool, bad, f.people.admin.id)).toBeNull();
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    for (const c of ["email", "push"] as const)
      expect(await canReceive(pool, d, c)).toBe(false);
    expect(
      (await api(`/notifications/${cap.delivery.notification_id}`, "admin"))
        .status,
    ).toBe(404);
    expect(
      (await api(`/admin/queues/contacts?q=${r.reference}`, "admin")).status,
    ).toBe(403);
    const rest = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?id=eq.${cap.delivery.notification_id}&select=id`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${f.people.admin.token}`,
        },
      },
    );
    expect(rest.status).toBe(200);
    expect(await rest.json()).toEqual([]);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("respects email suppression and suspension without removing private enquiry history", async () => {
  const r = await submit(),
    e = await event(r.reference),
    d = {
      event_id: e.id,
      user_id: f.people.admin.id,
      email: f.people.admin.email,
      account_state: "active",
      category: "SERVICE",
    };
  await transaction(async (db) => {
    await db.query(
      "insert into private.email_suppressions(email,reason) values($1,'complaint') on conflict do nothing",
      [f.people.admin.email],
    );
    expect(await canReceive(db, d)).toBe(false);
    await db.query("delete from private.email_suppressions where email=$1", [
      f.people.admin.email,
    ]);
  });
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.admin.id],
  );
  try {
    expect(await canReceive(pool, d)).toBe(false);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.admin.id],
    );
  }
  expect(
    await one(pool, "select id from private.support_contacts where id=$1", [
      r.reference,
    ]),
  ).toBeTruthy();
});
it("keeps intake immutable to the runtime login and private from direct browser roles", async () => {
  const r = await submit();
  expect((await runtime.query("select current_user role")).rows[0].role).toBe(
    "pitchside_api",
  );
  expect(
    (
      await runtime.query(
        "select id from private.support_contacts where id=$1",
        [r.reference],
      )
    ).rowCount,
  ).toBe(1);
  for (const sql of [
    "update private.support_contacts set message='replacement' where id=$1",
    "delete from private.support_contacts where id=$1",
  ])
    await expect(runtime.query(sql, [r.reference])).rejects.toMatchObject({
      code: "42501",
    });
  for (const role of ["anon", "authenticated"])
    await transaction(async (db) => {
      await db.query(`set local role ${role}`);
      expect((await db.query("select current_user role")).rows[0].role).toBe(
        role,
      );
      await expect(
        db.query("select * from private.support_contacts"),
      ).rejects.toMatchObject({ code: "42501" });
    });
});
it("rolls an actual outbox constraint failure back and retries as one new receipt/event", async () => {
  const v = input(),
    name = `contact_fault_${randomUUID().replaceAll("-", "")}`;
  await pool.query(
    `alter table private.outbox add constraint ${name} check(event_type<>'support.contact_received') not valid`,
  );
  try {
    await expect(submit(v)).rejects.toMatchObject({ code: "23514" });
    expect(
      await one(
        pool,
        "select id from private.support_contacts where request_id=$1",
        [v.request_id],
      ),
    ).toBeUndefined();
  } finally {
    await pool.query(`alter table private.outbox drop constraint ${name}`);
  }
  const r = await submit(v);
  expect(await submit(v)).toEqual(r);
  expect(await event(r.reference)).toBeTruthy();
});
