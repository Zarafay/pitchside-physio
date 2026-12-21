import pg from "pg";
import fs from "node:fs";
import { parse } from "dotenv";
import { assertRuntimeRole } from "../apps/api/src/db-role.ts";
import { assertProjectDatabase } from "../apps/api/src/db-identity.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import {
  observeIncident,
  remindIncident,
} from "../apps/api/src/operational-incidents.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  incidentPresentation,
  type IncidentSource,
} from "../packages/contracts/src/incident-presentation.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
const runtimeUrl = new URL(parse(fs.readFileSync(".env.local")).DATABASE_URL);
if (!["localhost", "127.0.0.1"].includes(runtimeUrl.hostname))
  throw Error("Local runtime database required");
const runtimePool = new pg.Pool({
  connectionString: runtimeUrl.toString(),
  onConnect: async (client) => {
    await assertProjectDatabase(client);
    await assertRuntimeRole(client);
  },
});
async function runtimeTransaction<T>(fn: (db: pg.PoolClient) => Promise<T>) {
  const client = await runtimePool.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
let f: RefundFixture;
const ids: string[] = [];
const source: IncidentSource = {
  service: "email_queue",
  role: "publisher",
  operation: "publish",
};
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  if (f) await cleanupRefundFixture(f, { resources: ids });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [ids],
  );
  await runtimePool.end();
  await pool.end();
});
async function observe(
  key = `PRIVATE_${randomUUID()}`,
  revision = 1,
  failing = true,
  diagnostic: IncidentSource | undefined = source,
) {
  const row = await runtimeTransaction(async (db) => {
    return observeIncident(db, {
      kind: "ops.provider_outage",
      component: "worker",
      sourceKey: key,
      revision,
      failing,
      ...(diagnostic ? { source: diagnostic } : {}),
    });
  });
  if (row && !ids.includes(row.id)) ids.push(row.id);
  return row;
}
const state = (id: string) =>
  one(pool, "select * from private.operational_incidents where id=$1", [id]);
it("keeps diagnostic identity through repeats, recovery and reopening using the runtime role", async () => {
  const opened = await observe();
  const expected = {
    source_service: "email_queue",
    source_role: "publisher",
    source_operation: "publish",
  };
  expect(opened).toMatchObject(expected);
  const deadline = opened.acknowledgement_due_at;
  const repeated = await observe(opened.source_key, 2, true);
  expect(repeated.acknowledgement_due_at).toEqual(deadline);
  expect(await observe(opened.source_key, 3, false)).toMatchObject({
    ...expected,
    status: "recovered",
  });
  expect(await observe(opened.source_key, 4, true)).toMatchObject({
    ...expected,
    status: "open",
    cycle: 2,
  });
  // An older deployment can omit diagnostics without erasing the snapshot.
  await transaction((db) =>
    observeIncident(db, {
      kind: "ops.provider_outage",
      component: "worker",
      sourceKey: opened.source_key,
      revision: 5,
      failing: true,
    }),
  );
  expect(await state(opened.id)).toMatchObject(expected);
  await expect(
    observe(opened.source_key, 6, true, {
      ...source,
      service: "notification_queue",
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(Number((await state(opened.id)).source_revision)).toBe(5);
});
it("enriches legacy incidents only on a newer observation without extending their deadline", async () => {
  const key = randomUUID();
  const old = await transaction((db) =>
    observeIncident(db, {
      kind: "ops.provider_outage",
      component: "worker",
      sourceKey: key,
      revision: 10,
      failing: true,
    }),
  );
  ids.push(old.id);
  expect((await observe(key, 9)).source_service).toBeNull();
  const enriched = await observe(key, 11);
  expect(enriched.source_service).toBe("email_queue");
  expect(enriched.acknowledgement_due_at).toEqual(old.acknowledgement_due_at);
  expect(enriched.revision).toBe(old.revision);
});
it("rejects raw diagnostics and incompatible service/role/operation combinations at the observation boundary", async () => {
  for (const invalid of [
    { ...source, rawError: "PRIVATE" },
    { ...source, service: "arn:PRIVATE" },
    { ...source, operation: "receive" },
    { ...source, service: "email_feedback" },
    { service: "email_feedback", role: "consumer", operation: "defer" },
  ])
    await expect(
      transaction((db) =>
        observeIncident(db, {
          kind: "ops.provider_outage",
          component: "worker",
          sourceKey: randomUUID(),
          revision: 1,
          failing: true,
          source: invalid as any,
        }),
      ),
    ).rejects.toThrow();
  await expect(
    transaction((db) =>
      observeIncident(db, {
        kind: "ops.queue_lag",
        component: "email",
        sourceKey: randomUUID(),
        revision: 1,
        failing: true,
        source,
      }),
    ),
  ).rejects.toThrow();
});
it("enforces complete allowlisted immutable diagnostics in PostgreSQL, including runtime writes", async () => {
  const row = await observe();
  for (const values of [
    [null, null, null],
    ["email_queue", null, "publish"],
    ["PRIVATE", "publisher", "publish"],
    ["email_queue", "consumer", "publish"],
    ["email_feedback", "publisher", "preflight"],
    ["notification_queue", "publisher", "publish"],
  ])
    await expect(
      runtimeTransaction(async (db) => {
        await db.query(
          "update private.operational_incidents set source_service=$2,source_role=$3,source_operation=$4 where id=$1",
          [row.id, ...values],
        );
      }),
    ).rejects.toMatchObject({ code: "23514" });
  // The all-null legacy exception cannot bypass partial/invalid insert checks.
  for (const values of [
    ["email_queue", null, null],
    [null, "consumer", "receive"],
    ["email_feedback", "consumer", "defer"],
  ])
    await expect(
      transaction((db) =>
        db.query(
          "insert into private.operational_incidents(kind,component,source_key,status,source_revision,source_service,source_role,source_operation) values('ops.provider_outage','worker',$1,'open',1,$2,$3,$4)",
          [randomUUID(), ...values],
        ),
      ),
    ).rejects.toMatchObject({ code: "23514" });
});
it("exposes only safe diagnostics and saved deadlines to MFA admins; private source text is not searchable", async () => {
  const row = await observe();
  const url = `http://127.0.0.1:4100/api/v1/admin/queues/incidents?q=${row.id}`;
  for (const role of ["requester", "practitioner", "password"])
    expect(
      (
        await fetch(url, {
          headers: { Authorization: `Bearer ${f.people[role].token}` },
        })
      ).status,
    ).toBe(403);
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${f.people.admin.token}` },
  });
  expect(response.status).toBe(200);
  const page = await response.json();
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({
    id: row.id,
    source_service: "email_queue",
    source_role: "publisher",
    source_operation: "publish",
    acknowledgement_due_at: row.acknowledgement_due_at.toISOString(),
  });
  expect(Object.keys(page.items[0]).sort()).toEqual(
    [
      "id",
      "kind",
      "component",
      "source_service",
      "source_role",
      "source_operation",
      "worker_task",
      "worker_problem",
      "worker_failure_category",
      "worker_failure_stage",
      "status",
      "cycle",
      "revision",
      "opened_at",
      "observed_at",
      "acknowledged_at",
      "recovered_at",
      "reminded_at",
      "acknowledgement_due_at",
      "security_report",
    ].sort(),
  );
  expect(page.items[0].security_report).toBeNull();
  expect(JSON.stringify(page)).not.toContain("PRIVATE");
  expect((await readAdminQueue("incidents", { q: row.source_key })).total).toBe(
    0,
  );
  expect(
    (await readAdminQueue("incidents", { q: "Email queue" })).items.some(
      (x: any) => x.id === row.id,
    ),
  ).toBe(true);

  expect(
    (await readAdminQueue("incidents", { q: "email_queue" })).items.some(
      (x: any) => x.id === row.id,
    ),
  ).toBe(true);
});
it("delivers safe source labels and specific recovery limits to the administrator in-app and local email capture", async () => {
  const row = await observe();
  const event = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='ops.provider_outage'",
    [row.id],
  );
  const opened = await waitForNotificationCapture(event.id, f.people.admin.id);
  expect(opened.delivery.body).toContain(
    "Email queue · Publisher · Queue publish",
  );
  expect(opened.delivery.body).not.toMatch(/PRIVATE|arn:|amazonaws/);
  await pool.query(
    "update private.operational_incidents set acknowledgement_due_at=clock_timestamp()-interval '1 minute' where id=$1",
    [row.id],
  );
  await transaction((db) => remindIncident(db, row.id));
  const reminder = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='ops.urgent_notice_unacknowledged'",
    [row.id],
  );
  const reminded = await waitForNotificationCapture(
    reminder.id,
    f.people.admin.id,
  );
  const captureResponse = await fetch(
    `http://127.0.0.1:55424/api/v1/message/${encodeURIComponent(reminded.captureId)}`,
  );
  expect(captureResponse.ok).toBe(true);
  expect((await captureResponse.json()).Subject).toBe(
    "An urgent operational incident needs follow-up",
  );
  expect(
    (
      await one(
        pool,
        "select title from public.notifications where event_id=$1 and user_id=$2",
        [reminder.id, f.people.admin.id],
      )
    ).title,
  ).toBe("An urgent operational incident needs follow-up");
  await observe(row.source_key, 2, false);
  const recovery = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='ops.incident_recovered'",
    [row.id],
  );
  const recovered = await waitForNotificationCapture(
    recovery.id,
    f.people.admin.id,
  );
  expect(recovered.delivery.body).toContain(
    "does not confirm delivery to a recipient",
  );
  expect(recovered.delivery.href).toBe("/admin?tab=incidents&filter=recovered");
}, 30000);
it("falls back safely for legacy/unknown fields and distinguishes empty reads from delivery", () => {
  expect(
    incidentPresentation({ kind: "ops.provider_outage", component: "worker" })
      .detail,
  ).toBe("Background processing");
  expect(
    JSON.stringify(
      incidentPresentation({
        kind: "PRIVATE",
        component: "PRIVATE",
        source_service: "__proto__",
        source_role: "constructor",
        source_operation: "toString",
      }),
    ),
  ).not.toMatch(/PRIVATE|__proto__|constructor|toString/);
  expect(
    incidentPresentation({
      kind: "ops.provider_outage",
      source_service: "email_feedback",
      source_role: "consumer",
      source_operation: "receive",
    }).recovery,
  ).toContain("may have been empty");
  expect(
    incidentPresentation({ kind: "ops.email_blocked" }).recovery,
  ).toContain("does not confirm delivery");
});
