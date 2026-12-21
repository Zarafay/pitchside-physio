import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  beginBackupVerification,
  backupVerificationPhase,
  finishBackupVerification,
  runBackupVerification,
  monitorBackupVerifications,
  backupSourceKey,
} from "../apps/api/src/backup-verification.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { incidentContext } from "../apps/api/src/operational-incidents.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture;
const scopes: string[] = [],
  runtime = runtimePool();
const scope = () => {
  const s = `test-backup-${randomUUID()}`;
  scopes.push(s);
  return s;
};
const incident = (s: string) =>
  one(
    pool,
    "select * from private.operational_incidents where kind='ops.backup_restore_failed' and source_key=$1",
    [backupSourceKey(s)],
  );
const events = (id: string) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 order by created_at",
    [id],
  );
const passed = async (id: string) => {
  await backupVerificationPhase(id, "cleanup");
  return finishBackupVerification(id, "passed");
};
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  const incidents = await rows(
    pool,
    "select id from private.operational_incidents where source_key=any($1::text[])",
    [scopes.map(backupSourceKey)],
  );
  if (f)
    await cleanupRefundFixture(f, { resources: incidents.map((x) => x.id) });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [incidents.map((x) => x.id)],
  );
  await pool.query(
    "delete from private.backup_verification_runs where scope=any($1::text[])",
    [scopes],
  );
  await runtime.end();
  await pool.end();
}, 30000);

it("captures a safe admin failure email, preserves the failed phase and revokes recipient eligibility", async () => {
  const s = scope();
  await expect(
    runBackupVerification(s, async (phase) => {
      await phase("restore");
      throw Error("PRIVATE_DATABASE_CONTENT password=SECRET_PATH");
    }),
  ).rejects.toThrow("Review the safe run receipt");
  const run = await one(
    pool,
    "select * from private.backup_verification_runs where scope=$1",
    [s],
  );
  expect(run).toMatchObject({
    status: "failed",
    phase: "restore",
    error_code: "check_failed",
  });
  const row = await incident(s),
    e = (await events(row.id))[0];
  expect(e.recipient_ids).toContain(f.people.admin.id);
  expect(e.recipient_ids).not.toContain(f.people.requester.id);
  const capture = await waitForNotificationCapture(e.id, f.people.admin.id);
  expect(capture.delivery.href).toBe("/admin?tab=incidents");
  expect(JSON.stringify([run, e, capture.delivery])).not.toMatch(
    /SECRET_PATH|PRIVATE_DATABASE_CONTENT|password=/,
  );
  expect(capture.delivery.body).toContain("Backup");
  const d = {
    ...capture.delivery,
    event_id: e.id,
    user_id: f.people.admin.id,
    email: f.people.admin.email,
  };
  expect(await canReceive(pool, d, "email")).toBe(true);
  try {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      f.people.admin.id,
    ]);
    expect(await canReceive(pool, d, "email")).toBe(false);
    expect(await canReceive(pool, d, "push")).toBe(false);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
}, 25000);

it("deduplicates repeated failures and concurrent completions, then recovers and reopens once", async () => {
  const s = scope(),
    first = await beginBackupVerification(s);
  await Promise.all([
    finishBackupVerification(first.id, "failed"),
    finishBackupVerification(first.id, "failed"),
  ]);
  const second = await beginBackupVerification(s);
  await finishBackupVerification(second.id, "failed");
  const row = await incident(s);
  expect(await events(row.id)).toHaveLength(1);
  const recovered = await beginBackupVerification(s);
  await passed(recovered.id);
  const es = await events(row.id);
  expect(es.map((e) => e.event_type)).toEqual([
    "ops.backup_restore_failed",
    "ops.incident_recovered",
  ]);
  expect(await incidentContext(pool, es[0], f.people.admin.id)).toBeNull();
  const cap = await waitForNotificationCapture(es[1].id, f.people.admin.id);
  expect(cap.delivery.body).toContain("Production recovery");
  const next = await beginBackupVerification(s);
  await finishBackupVerification(next.id, "failed");
  expect((await incident(s)).cycle).toBe(2);
  expect((await events(row.id)).map((e) => e.event_type)).toEqual([
    "ops.backup_restore_failed",
    "ops.incident_recovered",
    "ops.backup_restore_failed",
  ]);
}, 25000);

it("orders results by run start so old successes cannot clear newer failures and old failures cannot reopen after success", async () => {
  const s = scope(),
    older = await beginBackupVerification(s),
    newer = await beginBackupVerification(s);
  await finishBackupVerification(newer.id, "failed");
  await passed(older.id);
  expect((await incident(s)).status).toBe("open");
  expect(await events((await incident(s)).id)).toHaveLength(1);
  const clean = scope(),
    slow = await beginBackupVerification(clean),
    fast = await beginBackupVerification(clean);
  await passed(fast.id);
  await finishBackupVerification(slow.id, "failed");
  expect(await incident(clean)).toBeUndefined();
});

it("detects interrupted runs once and prevents a late success from rewriting their receipt", async () => {
  const s = scope();
  const run = await one(
    pool,
    "insert into private.backup_verification_runs(scope,phase,deadline_at) values($1,'cleanup',clock_timestamp()-interval '1 second') returning *",
    [s],
  );
  await expect(
    finishBackupVerification(run.id, "passed"),
  ).rejects.toMatchObject({ status: 409 });
  await monitorBackupVerifications();
  await monitorBackupVerifications();
  expect(
    await one(
      pool,
      "select * from private.backup_verification_runs where id=$1",
      [run.id],
    ),
  ).toMatchObject({ status: "failed", error_code: "interrupted" });
  expect(await events((await incident(s)).id)).toHaveLength(1);
  await expect(passed(run.id)).rejects.toMatchObject({ status: 409 });
  const live = await beginBackupVerification(s);
  await expect(
    finishBackupVerification(live.id, "failed", "interrupted"),
  ).rejects.toMatchObject({ status: 409 });
  await passed(live.id);
});

it("rolls the result and incident back if the durable alert cannot be committed", async () => {
  const s = scope(),
    run = await beginBackupVerification(s);
  await pool.query(
    "alter table private.outbox add constraint qa_backup_notice_failure check(event_type<>'ops.backup_restore_failed') not valid",
  );
  try {
    await expect(
      finishBackupVerification(run.id, "failed"),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint qa_backup_notice_failure",
    );
  }
  expect(
    (
      await one(
        pool,
        "select status from private.backup_verification_runs where id=$1",
        [run.id],
      )
    ).status,
  ).toBe("running");
  expect(await incident(s)).toBeUndefined();
  await finishBackupVerification(run.id, "failed");
  expect(await events((await incident(s)).id)).toHaveLength(1);
});

it("requires cleanup for success and restricts browser access, runtime identity changes and terminal rewrites", async () => {
  const s = scope(),
    run = await one(
      runtime,
      "insert into private.backup_verification_runs(scope) values($1) returning *",
      [s],
    );
  await expect(
    finishBackupVerification(run.id, "passed"),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    runtime.query(
      "update private.backup_verification_runs set scope='changed' where id=$1",
      [run.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await runtime.query(
    "update private.backup_verification_runs set phase='cleanup' where id=$1",
    [run.id],
  );
  await finishBackupVerification(run.id, "passed");
  await expect(
    runtime.query(
      "update private.backup_verification_runs set phase='restore' where id=$1",
      [run.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query("delete from private.backup_verification_runs where id=$1", [
      run.id,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"])
    expect(
      (
        await one(
          pool,
          "select has_table_privilege($1,'private.backup_verification_runs','SELECT') allowed",
          [role],
        )
      ).allowed,
    ).toBe(false);
});
