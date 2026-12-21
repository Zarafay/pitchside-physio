import { beforeAll, afterAll, afterEach, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  monitorNotificationQueues,
  observeIncident,
  remindIncident,
  incidentContext,
  incidentPolicy,
} from "../apps/api/src/operational-incidents.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { isMobileDestination } from "../packages/contracts/src/navigation.ts";
let f: RefundFixture;
const incidents: string[] = [];
beforeAll(async () => {
  f = await createRefundFixture();
});
afterEach(async () => {
  await pool.query(
    "update public.profiles set is_admin=true,verification_status='verified' where id=$1",
    [f.people.admin.id],
  );
  await pool.query("delete from private.email_suppressions where email=$1", [
    f.people.admin.email,
  ]);
});
afterAll(async () => {
  if (f) await cleanupRefundFixture(f, { resources: incidents });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [incidents],
  );
  await pool.end();
});
async function sample(failing = true, revision = 1, key = randomUUID()) {
  const row = await transaction((db) =>
    observeIncident(db, {
      kind: "ops.queue_lag",
      sourceKey: key,
      component: "outbox",
      revision,
      failing,
    }),
  );
  if (row && !incidents.includes(row.id)) incidents.push(row.id);
  return row;
}
const state = (id: string) =>
  one(pool, "select * from private.operational_incidents where id=$1", [id]);
const events = (id: string, type?: string) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 and ($2::text is null or event_type=$2) order by created_at",
    [id, type ?? null],
  );
async function api(
  id: string,
  revision: number,
  actor = "admin",
  reason = "Reviewing the delayed notification processing",
) {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/admin/incidents/${id}/acknowledge`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(actor ? { Authorization: `Bearer ${f.people[actor].token}` } : {}),
      },
      body: JSON.stringify({ revision, reason }),
    },
  );
  return { status: r.status, body: await r.json() };
}
it("deduplicates concurrent failures, fences stale observations and reopens in a new cycle", async () => {
  const key = randomUUID();
  const result = await Promise.all(
    Array.from({ length: 6 }, () => sample(true, 1, key)),
  );
  expect(new Set(result.map((x) => x.id)).size).toBe(1);
  const row = result[0];
  expect(await events(row.id, "ops.queue_lag")).toHaveLength(1);
  await sample(true, 2, key);
  expect((await state(row.id)).revision).toBe(1);
  await sample(false, 3, key);
  await sample(true, 2, key);
  expect((await state(row.id)).status).toBe("recovered");
  expect(await events(row.id, "ops.incident_recovered")).toHaveLength(1);
  await sample(true, 4, key);
  expect(await state(row.id)).toMatchObject({
    status: "open",
    cycle: 2,
    revision: 3,
  });
  expect(await events(row.id, "ops.queue_lag")).toHaveLength(2);
});
it("does not create healthy incidents and rolls back event plus state atomically", async () => {
  const key = randomUUID();
  expect(await sample(false, 1, key)).toBeNull();
  await expect(
    transaction(async (db) => {
      await observeIncident(db, {
        kind: "ops.queue_lag",
        sourceKey: key,
        component: "email",
        revision: 1,
        failing: true,
      });
      throw Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(
    await one(
      pool,
      "select id from private.operational_incidents where source_key=$1",
      [key],
    ),
  ).toBeUndefined();
});
it("captures open, acknowledgement and recovery emails with current state links", async () => {
  const row = await sample();
  const opened = (await events(row.id, "ops.queue_lag"))[0];
  const initial = await waitForNotificationCapture(
    opened.id,
    f.people.admin.id,
  );
  expect(initial.delivery.href).toBe("/admin?tab=incidents");
  expect((await api(row.id, 1)).status).toBe(200);
  const ack = (await events(row.id, "ops.incident_acknowledged"))[0];
  const acknowledged = await waitForNotificationCapture(
    ack.id,
    f.people.admin.id,
  );
  expect(acknowledged.delivery.body).toContain(
    "Monitoring will confirm recovery",
  );
  await sample(false, 2, row.source_key);
  const recovered = (await events(row.id, "ops.incident_recovered"))[0];
  const capture = await waitForNotificationCapture(
    recovered.id,
    f.people.admin.id,
  );
  expect(capture.delivery.body).toContain("no longer has overdue work");
  expect(await incidentContext(pool, opened, f.people.admin.id)).toBeNull();
  expect(await incidentContext(pool, ack, f.people.admin.id)).toBeNull();
  expect(mobileNotificationRoute(capture.delivery.href)).toBe(
    "/admin/incidents?filter=recovered",
  );
  expect(isMobileDestination("/admin/incidents")).toBe(true);
}, 30000);
it("requires MFA admin, reviewed revision and a reason; concurrent acknowledgements emit once", async () => {
  const row = await sample();
  for (const who of ["", "requester", "practitioner", "password"])
    expect((await api(row.id, 1, who)).status).toBe(who ? 403 : 401);
  expect((await api(row.id, 1, "admin", "short")).status).toBe(400);
  expect((await api(row.id, 4)).status).toBe(409);
  const results = await Promise.all([api(row.id, 1), api(row.id, 1)]);
  expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
  expect(await events(row.id, "ops.incident_acknowledged")).toHaveLength(1);
  expect(await state(row.id)).toMatchObject({
    status: "acknowledged",
    revision: 2,
  });
  expect(
    await rows(
      pool,
      "select id from private.audit where resource_id=$1 and event='operations.incident_acknowledged'",
      [row.id],
    ),
  ).toHaveLength(1);
});
it("sends one overdue reminder per cycle, suppresses it after acknowledgement and retains privacy", async () => {
  const row = await sample();
  await pool.query(
    "update private.operational_incidents set acknowledgement_due_at=clock_timestamp()-interval '1 minute' where id=$1",
    [row.id],
  );
  const result = await Promise.all([
    transaction((db) => remindIncident(db, row.id)),
    transaction((db) => remindIncident(db, row.id)),
  ]);
  expect(result.filter(Boolean)).toHaveLength(1);
  const reminder = (
    await events(row.id, "ops.urgent_notice_unacknowledged")
  )[0];
  await waitForNotificationCapture(reminder.id, f.people.admin.id);
  expect((await api(row.id, 1)).status).toBe(200);
  expect(await incidentContext(pool, reminder, f.people.admin.id)).toBeNull();
  expect(await transaction((db) => remindIncident(db, row.id))).toBe(false);
  const page = await readAdminQueue("incidents", { q: row.id });
  expect(page.items[0]).toMatchObject({ id: row.id, status: "acknowledged" });
  for (const key of [
    "source_key",
    "source_revision",
    "acknowledged_by",
    "search_text",
    "reason",
  ])
    expect(page.items[0][key]).toBeUndefined();
}, 30000);
it("retains email suppression and revoked-admin guards for contextual incident delivery", async () => {
  const row = await sample(),
    e = (await events(row.id))[0],
    d = {
      event_id: e.id,
      user_id: f.people.admin.id,
      is_admin: true,
      email: f.people.admin.email,
      account_state: "active",
    };
  expect(await canReceive(pool, d, "email")).toBe(true);
  await pool.query(
    "insert into private.email_suppressions(email,reason) values($1,'Synthetic blocked destination') on conflict do nothing",
    [f.people.admin.email],
  );
  expect(await canReceive(pool, d, "email")).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(true);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  expect(await canReceive(pool, d, "push")).toBe(false);
  expect((await api(row.id, 1)).status).toBe(403);
});
it("detects actual scoped outbox backlog, excludes alert traffic, recovers and does not duplicate alerts", async () => {
  const scope = `qa-incident:${randomUUID()}`;
  const e = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,queue_scope,next_attempt_at) values('preferences.changed','profile',$1,$2,$3,clock_timestamp()-interval '1 hour') returning *",
    [f.people.requester.id, [f.people.requester.id], scope],
  );
  const a = await monitorNotificationQueues(scope);
  incidents.push(...a);
  const b = await monitorNotificationQueues(scope);
  expect(b).toEqual(a);
  expect(a).toHaveLength(1);
  expect(await events(a[0], "ops.queue_lag")).toHaveLength(1);
  await pool.query(
    "update private.outbox set processed_at=clock_timestamp() where id=$1",
    [e.id],
  );
  await pool.query(
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,queue_scope,next_attempt_at) values('ops.provider_outage','profile',$1,$2,$3,clock_timestamp()-interval '1 hour')",
    [f.people.requester.id, [f.people.admin.id], scope],
  );
  await monitorNotificationQueues(scope);
  expect((await state(a[0])).status).toBe("recovered");
  expect(await events(a[0], "ops.incident_recovered")).toHaveLength(1);
});
it("detects actual email backlog without treating future retries as overdue", async () => {
  const scope = `qa-email-incident:${randomUUID()}`;
  const e = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
    [f.people.requester.id, [f.people.requester.id]],
  );
  const n = await one(
    pool,
    "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic queue check','Safe test','/profile','SECURITY') returning id",
    [e.id, f.people.requester.id],
  );
  const d = await one(
    pool,
    "insert into private.deliveries(notification_id,user_id,channel,status,email_queue_scope,email_provider,email_provider_scope,next_attempt_at) values($1,$2,'email','queued',$3,'ses','offline-incident-test',clock_timestamp()+interval '1 hour') returning id",
    [n.id, f.people.requester.id, scope],
  );
  expect(await monitorNotificationQueues(scope)).toHaveLength(0);
  await pool.query(
    "update private.deliveries set next_attempt_at=clock_timestamp()-interval '1 hour' where id=$1",
    [d.id],
  );
  const ids = await monitorNotificationQueues(scope);
  incidents.push(...ids);
  expect(ids).toHaveLength(1);
  expect((await state(ids[0])).component).toBe("email");
  await pool.query(
    "update private.deliveries set status='suppressed' where id=$1",
    [d.id],
  );
  await monitorNotificationQueues(scope);
  expect((await state(ids[0])).status).toBe("recovered");
});
it("denies direct authenticated database access to incident records", async () => {
  await expect(
    transaction(async (db) => {
      await db.query("set local role authenticated");
      await db.query("select id from private.operational_incidents limit 1");
    }),
  ).rejects.toMatchObject({ code: "42501" });
});
it("serializes recovery against acknowledgement without reopening or duplicate recovery events", async () => {
  const row = await sample();
  const [ack] = await Promise.all([
    api(row.id, 1),
    sample(false, 2, row.source_key),
  ]);
  expect([200, 409]).toContain(ack.status);
  expect((await state(row.id)).status).toBe("recovered");
  expect(await events(row.id, "ops.incident_recovered")).toHaveLength(1);
  expect((await api(row.id, 1)).status).toBe(409);
});

it("snapshots acknowledgement timing per incident cycle and keeps duplicate samples from extending it", async () => {
  const key = randomUUID();
  const opened = await sample(true, 1, key);
  expect(opened.acknowledgement_seconds).toBe(
    incidentPolicy.acknowledgementSeconds,
  );
  expect(opened.acknowledgement_policy_version).toBe(
    incidentPolicy.acknowledgementPolicyVersion,
  );
  expect(
    Math.abs(
      new Date(opened.acknowledgement_due_at).getTime() -
        new Date(opened.opened_at).getTime() -
        incidentPolicy.acknowledgementSeconds * 1000,
    ),
  ).toBeLessThan(100);
  await pool.query(
    "update private.operational_incidents set acknowledgement_due_at=clock_timestamp()+interval '1 hour',acknowledgement_seconds=3600,acknowledgement_policy_version='prior-policy-test',opened_at=clock_timestamp()-interval '2 hours' where id=$1",
    [opened.id],
  );
  const prior = await state(opened.id);
  await sample(true, 2, key);
  expect(await state(opened.id)).toMatchObject({
    acknowledgement_due_at: prior.acknowledgement_due_at,
    acknowledgement_seconds: 3600,
    acknowledgement_policy_version: "prior-policy-test",
  });
  expect(await transaction((db) => remindIncident(db, opened.id))).toBe(false);
  await sample(false, 3, key);
  const reopened = await sample(true, 4, key);
  expect(reopened).toMatchObject({
    cycle: 2,
    acknowledgement_seconds: incidentPolicy.acknowledgementSeconds,
    acknowledgement_policy_version: incidentPolicy.acknowledgementPolicyVersion,
    reminded_at: null,
  });
  expect(new Date(reopened.acknowledgement_due_at).getTime()).toBeLessThan(
    new Date(prior.acknowledgement_due_at).getTime(),
  );
});
