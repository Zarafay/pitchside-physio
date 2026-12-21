import { beforeAll, afterAll, it, expect } from "vitest";
import { randomInt, randomUUID } from "node:crypto";
import { pool, rows, one, transaction } from "../apps/api/src/db.ts";
import { configureEmailCapacityPolicy } from "../apps/api/src/email-capacity-policy.ts";
import {
  monitorEmailCapacity,
  observeEmailCapacity,
} from "../apps/api/src/email-capacity-monitor.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { localWorkerMonitorTasks } from "../apps/api/src/worker-monitor-runtime.ts";
import { incidentPresentation } from "@pitchside/contracts/incident-presentation";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
const runtime = runtimePool(),
  accounts: string[] = [];
let f: RefundFixture;
beforeAll(async () => {
  f = await createRefundFixture();
}, 30000);
afterAll(async () => {
  await pool.query(
    "update private.email_capacity_limits set enabled=false where account_id=any($1::text[])",
    [accounts],
  );
  const incidents = (
    await rows(
      pool,
      `select i.id from private.operational_incidents i join private.email_capacity_limits p on i.source_key in('email-capacity:'||p.id||':availability','email-capacity:'||p.id||':observer') where p.account_id=any($1::text[])`,
      [accounts],
    )
  ).map((x) => x.id);
  await cleanupRefundFixture(f, { resources: incidents });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [incidents],
  );
  await pool.query(
    "delete from private.email_capacity_admissions where account_id=any($1::text[])",
    [accounts],
  );
  await pool.query(
    "delete from private.email_capacity_limits where account_id=any($1::text[])",
    [accounts],
  );
  await runtime.end();
  await pool.end();
}, 30000);
async function setup(region = "eu-west-1") {
  const accountId = String(randomInt(100000000000, 999999999999));
  accounts.push(accountId);
  await transaction((db) =>
    configureEmailCapacityPolicy(db, {
      accountId,
      region,
      observerRole: "quota-observer",
      enabled: true,
      maxPerSecond: 10,
      maxPerDay: 20,
      authReservedSecond: 2,
      essentialReservedSecond: 2,
      authReservedDay: 2,
      essentialReservedDay: 3,
      refreshSeconds: 30,
      freshnessSeconds: 90,
    }),
  );
  return (await one(
    pool,
    "select id,account_id,region from private.email_capacity_limits where account_id=$1",
    [accountId],
  ))!;
}
const diag = (p: any, db: any = runtime) =>
  one(db, "select * from private.email_capacity_diagnostics($1)", [p.id]);
const run = (p: any) => transaction((db) => observeEmailCapacity(db, p.id));
const incident = (p: any, suffix = "availability") =>
  one(pool, "select * from private.operational_incidents where source_key=$1", [
    `email-capacity:${p.id}:${suffix}`,
  ]);
const overdue = (p: any) =>
  pool.query(
    "update private.email_capacity_observers set next_attempt_at=clock_timestamp()-interval '31 seconds' where account_id=$1",
    [p.account_id],
  );
const claim = async (p: any) =>
  (
    await one(
      runtime,
      "select private.claim_email_capacity_observation($1,$2,'quota-observer') c",
      [p.account_id, p.region],
    )
  ).c;
async function finish(p: any, c: any, outcome = "ok", sent = 0) {
  return (
    await one(
      runtime,
      "select private.finish_email_capacity_observation($1,$2,'quota-observer',$3,$4,$5,$6,$7,$8) ok",
      [
        p.account_id,
        p.region,
        c.claim_token,
        c.revision,
        outcome,
        outcome === "ok" ? 100 : null,
        outcome === "ok" ? 1000 : null,
        outcome === "ok" ? sent : null,
      ],
    )
  ).ok;
}
async function healthy(p: any) {
  await pool.query(
    "update private.email_capacity_observers set next_attempt_at=clock_timestamp()-interval '1 second' where account_id=$1",
    [p.account_id],
  );
  expect(await finish(p, await claim(p))).toBe(true);
}
async function api(who: string, q = "") {
  const r = await fetch(
    "http://127.0.0.1:4100/api/v1/admin/queues/email_capacity" + q,
    { headers: who ? { authorization: "Bearer " + f.people[who].token } : {} },
  );
  return { status: r.status, data: await r.json() };
}
it("requires full admin MFA and exposes only the safe projection", async () => {
  const p = await setup();
  await healthy(p);
  for (const who of ["", "requester", "practitioner", "password"])
    expect((await api(who)).status).toBe(who ? 403 : 401);
  const r = await api("admin", "?q=" + p.id);
  expect(r.status).toBe(200);
  expect(r.data.items).toHaveLength(1);
  const d = r.data.items[0];
  expect(d).toMatchObject({
    id: p.id,
    region: p.region,
    availability: "available",
    observer_state: "healthy",
  });
  for (const key of [
    "account_id",
    "role_name",
    "claim_token",
    "lease_expires_at",
    "source_id",
    "attempt_id",
  ])
    expect(d).not.toHaveProperty(key);
  expect(JSON.stringify(r.data)).not.toContain(p.account_id);
});
it("denies raw runtime reads and browser/Auth diagnostic execution", async () => {
  const p = await setup();
  expect((await diag(p)).id).toBe(p.id);
  for (const t of [
    "email_capacity_limits",
    "email_capacity_admissions",
    "email_capacity_observers",
  ])
    await expect(
      runtime.query("select * from private." + t),
    ).rejects.toMatchObject({ code: "42501" });
  const privileges = await rows(
    pool,
    `select r,has_function_privilege(r,'private.email_capacity_diagnostics(uuid,boolean)','execute') diagnostic,has_function_privilege(r,'private.email_capacity_monitor_targets()','execute') targets from unnest(array['anon','authenticated','supabase_auth_admin','pitchside_api']) r`,
  );
  for (const p of privileges) {
    expect(p.diagnostic).toBe(p.r === "pitchside_api");
    expect(p.targets).toBe(p.r === "pitchside_api");
  }
  await expect(
    runtime.query(
      "select * from private.email_capacity_diagnostics(null,true)",
    ),
  ).rejects.toThrow("One capacity reference");
});
it("grants initial grace but alerts if a configured observer never starts", async () => {
  const p = await setup();
  await run(p);
  expect(await incident(p)).toBeUndefined();
  await overdue(p);
  await run(p);
  expect((await incident(p)).status).toBe("open");
  expect((await incident(p, "observer")).status).toBe("open");
});
it("a new live claim cannot extend the expected successful-check deadline", async () => {
  const p = await setup();
  await overdue(p);
  const c = await claim(p);
  expect(c.claim_token).toBeTruthy();
  expect((await diag(p)).observer_state).toBe("overdue");
  await run(p);
  expect((await incident(p, "observer")).status).toBe("open");
  expect(await finish(p, c)).toBe(true);
  await run(p);
  expect((await incident(p, "observer")).status).toBe("recovered");
  expect((await incident(p)).status).toBe("recovered");
});
it("idle/start heartbeats and disabling cannot heal an existing observer incident", async () => {
  const p = await setup();
  await overdue(p);
  await run(p);
  await pool.query(
    "update private.email_capacity_observers set next_attempt_at=clock_timestamp()+interval '30 seconds' where account_id=$1",
    [p.account_id],
  );
  await run(p);
  expect((await incident(p, "observer")).status).toBe("open");
  await pool.query(
    "update private.email_capacity_limits set enabled=false where id=$1",
    [p.id],
  );
  await run(p);
  expect((await diag(p)).availability).toBe("disabled");
  expect((await incident(p, "observer")).status).toBe("open");
  await pool.query(
    "update private.email_capacity_limits set enabled=true where id=$1",
    [p.id],
  );
  await healthy(p);
  await run(p);
  expect((await incident(p, "observer")).status).toBe("recovered");
});
it("expired and missing observers alert without any sending attempt", async () => {
  const p = await setup();
  await claim(p);
  await pool.query(
    "update private.email_capacity_observers set lease_expires_at=clock_timestamp()-interval '1 second' where account_id=$1",
    [p.account_id],
  );
  expect((await diag(p)).observer_state).toBe("expired");
  await run(p);
  expect((await incident(p, "observer")).status).toBe("open");
  const q = await setup();
  await pool.query(
    "delete from private.email_capacity_observers where account_id=$1",
    [q.account_id],
  );
  expect((await diag(q)).observer_state).toBe("missing");
  await run(q);
  expect((await incident(q, "observer")).status).toBe("open");
  expect(
    (
      await one(
        pool,
        "select count(*) n from private.email_capacity_admissions where account_id=any($1::text[])",
        [[p.account_id, q.account_id]],
      )
    ).n,
  ).toBe("0");
});
it("provider failure deduplicates, reminds, recovers and reopens with local in-app/email evidence", async () => {
  const p = await setup();
  expect(await finish(p, await claim(p), "unavailable")).toBe(true);
  await run(p);
  const i = await incident(p);
  expect(i.status).toBe("open");
  await Promise.all([run(p), run(p)]);
  expect((await incident(p)).cycle).toBe(1);
  const ev = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='ops.email_blocked'",
    [i.id],
  );
  expect(ev).toBeTruthy();
  const capture = await waitForNotificationCapture(ev.id, f.people.admin.id);
  expect(capture.captureId).toBeTruthy();
  expect(capture.delivery.body).toContain("Shared email capacity unavailable");
  await pool.query(
    "update private.operational_incidents set acknowledgement_due_at=clock_timestamp()-interval '1 second' where id=$1",
    [i.id],
  );
  await run(p);
  expect((await incident(p)).reminded_at).toBeTruthy();
  await healthy(p);
  await run(p);
  expect((await incident(p)).status).toBe("recovered");
  const recovered = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='ops.incident_recovered'",
    [i.id],
  );
  await waitForNotificationCapture(recovered.id, f.people.admin.id);
  await pool.query(
    "update private.email_capacity_limits set valid_until=clock_timestamp()-interval '1 second',observed_at=clock_timestamp()-interval '91 seconds' where id=$1",
    [p.id],
  );
  await run(p);
  expect(await incident(p)).toMatchObject({ status: "open", cycle: 2 });
}, 30000);
it("distinguishes stale, future, restore-held, zero-rate and exhausted capacity", async () => {
  const p = await setup();
  await healthy(p);
  for (const [sql, state] of [
    [
      "observed_at=clock_timestamp()-interval '91 seconds',valid_until=clock_timestamp()-interval '1 second'",
      "stale",
    ],
    [
      "observed_at=clock_timestamp()+interval '1 second',valid_until=clock_timestamp()+interval '91 seconds'",
      "clock_invalid",
    ],
    [
      "restore_not_before=clock_timestamp()+interval '30 minutes'",
      "restore_hold",
    ],
    [
      "restore_not_before='-infinity',observed_at=clock_timestamp(),valid_until=clock_timestamp()+interval '90 seconds',observed_max_second=0",
      "rate_unavailable",
    ],
    ["observed_max_second=100,observed_sent_day=20", "daily_exhausted"],
  ]) {
    await pool.query(
      "update private.email_capacity_limits set " + sql + " where id=$1",
      [p.id],
    );
    expect((await diag(p)).availability).toBe(state);
  }
});
it("class headroom matches the shared admission kernel without making three additive budgets", async () => {
  const p = await setup();
  await healthy(p);
  for (const lane of ["auth", "essential", "discovery"]) {
    await pool.query(
      "insert into private.email_capacity_admissions(attempt_id,account_id,region,source_kind,source_id,work_class,admitted_at) values($1,$2,$3,$4,$5,$6,clock_timestamp()-interval '2 seconds')",
      [
        randomUUID(),
        p.account_id,
        p.region,
        lane === "auth" ? "auth" : "notification",
        randomUUID(),
        lane,
      ],
    );
  }
  await pool.query(
    "update private.email_capacity_limits set observed_sent_day=4 where id=$1",
    [p.id],
  );
  expect(await diag(p)).toMatchObject({
    effective_rate: "10",
    effective_daily: "20",
    local_daily: "3",
    provider_daily: "4",
    auth_daily_remaining: "13",
    essential_daily_remaining: "12",
    discovery_daily_remaining: "10",
    auth_rate_remaining: "10",
    essential_rate_remaining: "8",
    discovery_rate_remaining: "6",
  });
  // Consume only the discovery daily headroom, keeping timestamps outside the 1s window.
  await pool.query(
    "insert into private.email_capacity_admissions(attempt_id,account_id,region,source_kind,source_id,work_class,admitted_at) select gen_random_uuid(),$1,$2,'notification',gen_random_uuid(),'discovery',clock_timestamp()-interval '2 seconds' from generate_series(1,10)",
    [p.account_id, p.region],
  );
  expect((await diag(p)).discovery_daily_remaining).toBe("0");
  const a = await one(
    pool,
    "select private.reserve_email_capacity_internal($1,$2,'notification',$3,$4,'discovery') v",
    [p.account_id, p.region, randomUUID(), randomUUID()],
  );
  expect(a.v).toMatchObject({ outcome: "deferred", reason: "daily" });
  expect((await diag(p)).auth_daily_remaining).toBe("3");
});
it("ordinary one-second rate pressure is not an outage", async () => {
  const p = await setup();
  await healthy(p);
  await transaction(async (db) => {
    await db.query(
      "insert into private.email_capacity_admissions(attempt_id,account_id,region,source_kind,source_id,work_class,admitted_at) select gen_random_uuid(),$1,$2,'auth',gen_random_uuid(),'auth',clock_timestamp() from generate_series(1,10)",
      [p.account_id, p.region],
    );
    expect((await diag(p, db)).availability).toBe("rate_limited");
    await observeEmailCapacity(db, p.id);
  });
  expect(await incident(p)).toBeUndefined();
});
it("lock waiting re-reads time and quota after acquiring the policy", async () => {
  const p = await setup();
  await healthy(p);
  const lock = await pool.connect();
  await lock.query("begin");
  try {
    await lock.query(
      "update private.email_capacity_limits set observed_at=clock_timestamp()-interval '90 seconds',valid_until=clock_timestamp()-interval '1 second' where id=$1",
      [p.id],
    );
    const pending = run(p);
    await lock.query("commit");
    await pending;
    expect((await incident(p)).status).toBe("open");
  } finally {
    await lock.query("rollback");
    lock.release();
  }
});
it("targets are narrow, read-only monitors are independent, and disabled policies are excluded", async () => {
  const p = await setup();
  await pool.query(
    "update private.email_capacity_limits set enabled=false where id=$1",
    [p.id],
  );
  const targets = await rows(
    runtime,
    "select * from private.email_capacity_monitor_targets()",
  );
  expect(targets.every((x) => Object.keys(x).join() === "id")).toBe(true);
  expect(targets.some((x) => x.id === p.id)).toBe(false);
  expect(localWorkerMonitorTasks().map((x) => x.name)).toContain(
    "email-capacity-monitor",
  );
  expect(
    localWorkerMonitorTasks("isolated-test").map((x) => x.name),
  ).not.toContain("email-capacity-monitor");
  expect(await monitorEmailCapacity(p.id)).toEqual({
    checked: 1,
    incidents: 0,
  });
});
it("filters and cursor binding prevent crossing queue/search scope", async () => {
  const region = "eu-west-2";
  for (let n = 0; n < 26; n++) {
    const p = await setup(region);
    await pool.query(
      "update private.email_capacity_limits set enabled=false where id=$1",
      [p.id],
    );
  }
  const first = await readAdminQueue("email_capacity", {
    filter: "disabled",
    q: region,
  });
  expect(first.total).toBe(26);
  expect(first.next_cursor).toBeTruthy();
  const next = await readAdminQueue("email_capacity", {
    filter: "disabled",
    q: region,
    after: first.next_cursor,
  });
  expect(new Set([...first.items, ...next.items].map((x) => x.id)).size).toBe(
    26,
  );
  const back = await readAdminQueue("email_capacity", {
    filter: "disabled",
    q: region,
    before: next.previous_cursor,
  });
  expect(back.items.map((x) => x.id)).toEqual(first.items.map((x) => x.id));
  await expect(
    readAdminQueue("email_capacity", {
      filter: "all",
      q: region,
      after: first.next_cursor,
    }),
  ).rejects.toThrow("different queue or filter");
  expect(
    (
      await readAdminQueue("email_capacity", {
        filter: "all",
        q: "%' OR 1=1 --",
      })
    ).total,
  ).toBe(0);
});
it("recovery copy never claims recipient delivery", () => {
  const p = incidentPresentation({
    component: "email_capacity",
    kind: "ops.email_blocked",
  });
  expect(JSON.stringify(p)).toContain("delivery are checked separately");
});

it("a successful quota check heals observer health even when daily sending capacity remains exhausted", async () => {
  const p = await setup();
  await overdue(p);
  await run(p);
  const c = await claim(p);
  expect(await finish(p, c, "ok", 20)).toBe(true);
  await run(p);
  expect((await diag(p)).availability).toBe("daily_exhausted");
  expect((await incident(p, "observer")).status).toBe("recovered");
  expect((await incident(p)).status).toBe("open");
});
it("one locked policy cannot starve later monitor targets", async () => {
  const p = await setup(),
    q = await setup();
  await overdue(q);
  const lock = await pool.connect();
  await lock.query("begin");
  try {
    await lock.query(
      "select id from private.email_capacity_limits where id=$1 for update",
      [p.id],
    );
    await expect(monitorEmailCapacity()).rejects.toThrow(
      "Email capacity monitoring incomplete",
    );
    expect((await incident(q, "observer")).status).toBe("open");
  } finally {
    await lock.query("rollback");
    lock.release();
  }
}, 10000);
