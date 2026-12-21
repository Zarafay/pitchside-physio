import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import { bookingCases } from "../apps/api/src/case-privacy.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
let f: RefundFixture, b: any, c: any, org: any;
const secret = "PRIVATE reporter narrative: synthetic confidential allegation";
const decision =
  "Support reviewed the case and cancelled this synthetic booking.";
async function api(path: string, who = "requester", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(f.people[who]?.token
        ? { Authorization: "Bearer " + f.people[who].token }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
  for (const [name, email] of Object.entries({
    manager: "new@example.test",
    payer: "club@example.test",
    owner: "physio@example.test",
    unrelated: "therapist@example.test",
  })) {
    const client = createAuthClient();
    const login = await client.auth.signInWithPassword({
      email,
      password: localDemoPassword(),
    });
    if (login.error) throw login.error;
    f.people[name] = {
      id: login.data.user!.id,
      token: login.data.session!.access_token,
    };
  }
  const made = await paidRefundBooking(f);
  b = made.b;
  org = await one(
    pool,
    "insert into public.organisations(name,county) values($1,'Dublin') returning id",
    ["Case privacy QA " + f.tag],
  );
  for (const [name, role] of [
    ["manager", "manager"],
    ["owner", "owner"],
    ["payer", "finance"],
  ]) {
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,$3)",
      [org.id, f.people[name].id, role],
    );
  }
  await pool.query("update public.jobs set organisation_id=$2 where id=$1", [
    made.j.id,
    org.id,
  ]);
  await pool.query(
    "update public.bookings set payer_id=$2,payment_provider='local_simulator' where id=$1",
    [b.id, f.people.payer.id],
  );
  const result = await api(`/bookings/${b.id}/cases`, "requester", {
    category: "dispute",
    description: secret,
  });
  expect(result.status, JSON.stringify(result.data)).toBe(200);
  c = await one(pool, "select * from public.cases where booking_id=$1", [b.id]);
}, 65000);
afterAll(async () => {
  if (org) {
    await pool.query(
      "update public.jobs set organisation_id=null where organisation_id=$1",
      [org.id],
    );
    await pool.query("delete from public.organisations where id=$1", [org.id]);
  }
  if (f) await cleanupRefundFixture(f);
});
for (const who of ["requester", "admin"])
  it(`${who} can read the private report through the authorized booking endpoint`, async () => {
    const r = await api(`/bookings/${b.id}`, who);
    expect(r.status).toBe(200);
    expect(r.data.cases).toEqual([
      expect.objectContaining({
        id: c.id,
        description: secret,
        description_visible: true,
        reporter_id: f.people.requester.id,
      }),
    ]);
  });
for (const who of ["practitioner", "manager", "owner", "payer"])
  it(`${who} sees shared status without reporter details`, async () => {
    const r = await api(`/bookings/${b.id}`, who);
    expect(r.status).toBe(200);
    expect(r.data.cases).toEqual([
      expect.objectContaining({
        id: c.id,
        status: "open",
        category: "dispute",
        description_visible: false,
        description: null,
        reporter_id: null,
      }),
    ]);
    expect(JSON.stringify(r.data)).not.toContain(secret);
  });
for (const [who, status] of [
  ["unrelated", 403],
  ["anonymous", 401],
  ["password", 403],
] as const)
  it(`${who} cannot read the case via a booking ID`, async () => {
    const r = await api(`/bookings/${b.id}`, who);
    expect(r.status).toBe(status);
    expect(JSON.stringify(r.data)).not.toContain(secret);
  });
it("revokes shared case access when a manager becomes unassigned finance", async () => {
  try {
    await pool.query(
      "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
      [org.id, f.people.manager.id],
    );
    expect((await api(`/bookings/${b.id}`, "manager")).status).toBe(403);
  } finally {
    await pool.query(
      "update public.memberships set role='manager' where organisation_id=$1 and user_id=$2",
      [org.id, f.people.manager.id],
    );
  }
});
it("requires both admin authorization and verified MFA in the projection helper", async () => {
  for (const permissions of [
    { is_admin: true, mfa_verified: false },
    { is_admin: false, mfa_verified: true },
  ]) {
    const r = await bookingCases(pool, b.id, {
      ...f.people.admin,
      ...permissions,
    });
    expect(r[0].description).toBeNull();
    expect(r[0].reporter_id).toBeNull();
  }
});
it("keeps the MFA admin case queue complete and denies participant and password-only admin queue access", async () => {
  const url = `/admin/queues/cases?q=${c.id}`;
  const r = await api(url, "admin");
  expect(r.status).toBe(200);
  expect(JSON.stringify(r.data)).toContain(secret);
  for (const who of [
    "requester",
    "practitioner",
    "manager",
    "payer",
    "password",
  ]) {
    const denied = await api(url, who);
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.data)).not.toContain(secret);
  }
});
it("does not allow direct Supabase browser-role reads of private case rows", async () => {
  for (const role of ["anon", "authenticated"]) {
    const grant = await one(
      pool,
      "select has_table_privilege($1,'public.cases','select') allowed",
      [role],
    );
    expect(grant.allowed).toBe(false);
  }
  const client = createAuthClient();
  const login = await client.auth.signInWithPassword({
    email: f.people.practitioner.email,
    password: localDemoPassword(),
  });
  expect(login.error).toBeNull();
  const r = await client.from("cases").select("*").eq("id", c.id);
  expect(r.error).not.toBeNull();
  expect(r.data).toBeNull();
});
it("keeps original report text out of event, inbox, and exact captured emails", async () => {
  const event = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='dispute.opened'",
    [b.id],
  );
  expect(event).toBeTruthy();
  expect(JSON.stringify(event)).not.toContain(secret);
  for (const who of [
    "requester",
    "practitioner",
    "manager",
    "payer",
    "admin",
  ]) {
    const captured = await waitForNotificationCapture(
      event.id,
      f.people[who].id,
    );
    expect(captured.delivery.body).not.toContain(secret);
    const mail = await fetch(
      `http://127.0.0.1:55424/api/v1/message/${captured.captureId}`,
    );
    expect(mail.status).toBe(200);
    expect(await mail.text()).not.toContain(secret);
  }
}, 85000);
it("protects a practitioner-authored report symmetrically", async () => {
  const made = await paidRefundBooking(f);
  const report = "Private practitioner account of this synthetic incident";
  const r = await api(`/bookings/${made.b.id}/cases`, "practitioner", {
    category: "no_show",
    description: report,
  });
  expect(r.status).toBe(200);
  expect(
    (await api(`/bookings/${made.b.id}`, "practitioner")).data.cases[0]
      .description,
  ).toBe(report);
  expect(
    (await api(`/bookings/${made.b.id}`, "requester")).data.cases[0]
      .description,
  ).toBeNull();
});
it("shares the admin decision after cancellation while preserving report privacy and exactly one decision event", async () => {
  const payload = { action: "cancel_refund", resolution: decision };
  expect((await api(`/admin/cases/${c.id}`, "requester", payload)).status).toBe(
    403,
  );
  expect((await api(`/admin/cases/${c.id}`, "password", payload)).status).toBe(
    403,
  );
  const resolved = await api(`/admin/cases/${c.id}`, "admin", payload);
  expect(resolved.status, JSON.stringify(resolved.data)).toBe(200);
  expect((await api(`/admin/cases/${c.id}`, "admin", payload)).status).toBe(
    409,
  );
  for (const who of [
    "requester",
    "practitioner",
    "manager",
    "payer",
    "admin",
  ]) {
    const r = await api(`/bookings/${b.id}`, who);
    expect(r.status).toBe(200);
    expect(r.data.status).toBe("cancelled");
    expect(r.data.cases[0]).toMatchObject({
      status: "resolved",
      resolution: decision,
    });
    expect(r.data.cases[0].description).toBe(
      ["requester", "admin"].includes(who) ? secret : null,
    );
  }
  const events = await rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='dispute.resolved'",
    [b.id],
  );
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain(secret);
  const capture = await waitForNotificationCapture(
    events[0].id,
    f.people.payer.id,
  );
  expect(capture.delivery.body).not.toContain(secret);
}, 25000);
