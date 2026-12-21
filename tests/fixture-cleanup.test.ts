import { localDemoAdminEmail } from "../scripts/lib/local-demo.ts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { authAdmin } from "../apps/api/src/auth.ts";
import { randomUUID, createHash } from "node:crypto";
import { pool, one } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";

beforeAll(async () => {
  await waitForSharedIPBudget({ api: 0, auth: 12, mfa: 3 });
}, 65000);
afterAll(async () => {
  await pool.end();
});
async function blockedBy(pid: number) {
  for (let n = 0; n < 80; n++) {
    const r = await one(
      pool,
      "select exists(select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))) blocked",
      [pid],
    );
    if (r.blocked) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error("Fixture cleanup did not reach the held lock");
}
it("lets a profile-owning eligibility worker finish before fixture state deletion", async () => {
  const f = await createRefundFixture(),
    { b } = await paidRefundBooking(f),
    worker = await pool.connect();
  let cleanup: Promise<unknown> | undefined;
  try {
    await worker.query("begin");
    const {
      rows: [{ pid }],
    } = await worker.query("select pg_backend_pid() pid");
    await worker.query(
      "select id from public.profiles where id=$1 for update",
      [f.people.practitioner.id],
    );
    cleanup = cleanupRefundFixture(f);
    void cleanup.catch(() => {});
    await blockedBy(pid);
    await worker.query("set local lock_timeout='1500ms'");
    const state = await worker.query(
      "select booking_id from private.booking_eligibility_state where booking_id=$1 for update",
      [b.id],
    );
    expect(state.rowCount).toBe(1);
    await worker.query("commit");
    await cleanup;
    expect(
      await one(pool, "select id from public.profiles where id=$1", [
        f.people.practitioner.id,
      ]),
    ).toBeUndefined();
  } finally {
    await worker.query("rollback");
    worker.release();
    if (cleanup) await cleanup;
    else await cleanupRefundFixture(f);
  }
}, 30000);
it("serializes recipient-only fanout and preserves the other resource and recipient history", async () => {
  const f = await createRefundFixture(),
    worker = await pool.connect(),
    event = randomUUID();
  let cleanup: Promise<unknown> | undefined;
  try {
    const other = await one(
      pool,
      "select id from public.profiles where email=$1",
      [localDemoAdminEmail],
    );
    expect(other).toBeTruthy();
    await pool.query(
      "insert into private.outbox(id,event_type,resource_type,resource_id,recipient_ids,processed_at) values($1,'preferences.changed','profile',$2,$3,clock_timestamp())",
      [event, other.id, [other.id, f.people.admin.id]],
    );
    await pool.query(
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic cleanup check','Retained other-recipient history','/settings','TRANSACTIONAL')",
      [event, other.id],
    );
    await worker.query("begin");
    const {
      rows: [{ pid }],
    } = await worker.query("select pg_backend_pid() pid");
    await worker.query("select id from private.outbox where id=$1 for update", [
      event,
    ]);
    cleanup = cleanupRefundFixture(f);
    void cleanup.catch(() => {});
    await blockedBy(pid);
    await worker.query("set local lock_timeout='1500ms'");
    await worker.query(
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic cleanup check','Fixture recipient','/settings','TRANSACTIONAL')",
      [event, f.people.admin.id],
    );
    await worker.query("commit");
    await cleanup;
    expect(
      await one(pool, "select id from private.outbox where id=$1", [event]),
    ).toBeTruthy();
    expect(
      await one(
        pool,
        "select id from public.notifications where event_id=$1 and user_id=$2",
        [event, other.id],
      ),
    ).toBeTruthy();
    expect(
      await one(
        pool,
        "select id from public.notifications where event_id=$1 and user_id=$2",
        [event, f.people.admin.id],
      ),
    ).toBeUndefined();
  } finally {
    await worker.query("rollback");
    worker.release();
    if (cleanup) await cleanup;
    else await cleanupRefundFixture(f);
    await pool.query("delete from public.notifications where event_id=$1", [
      event,
    ]);
    await pool.query("delete from private.outbox where id=$1", [event]);
  }
}, 30000);

it("removes partially created fixtures when a later account creation fails", async () => {
  const original = authAdmin.auth.admin.createUser.bind(authAdmin.auth.admin);
  let created: string | undefined;
  const fault = new Error("Synthetic fixture creation failure");
  const spy = vi
    .spyOn(authAdmin.auth.admin, "createUser")
    .mockImplementationOnce(async (attributes) => {
      const result = await original(attributes);
      created = result.data.user?.id;
      return result;
    })
    .mockRejectedValueOnce(fault);
  try {
    await expect(createRefundFixture()).rejects.toBe(fault);
    expect(created).toBeTruthy();
    expect(
      await one(pool, "select id from public.profiles where id=$1", [created]),
    ).toBeUndefined();
    expect(
      await one(pool, "select id from auth.users where id=$1", [created]),
    ).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

it("lets email finalization lock its source before fixture watermark cleanup", async () => {
  const f = await createRefundFixture(),
    worker = await pool.connect();
  const scope = `cleanup-${f.tag}`,
    key = createHash("sha256").update(scope).digest("hex");
  let cleanup: Promise<unknown> | undefined;
  try {
    const e = await one(
      pool,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,clock_timestamp()) returning id",
      [f.people.requester.id, [f.people.requester.id]],
    );
    const n = await one(
      pool,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic source cleanup','Fixture','/profile','SECURITY') returning id",
      [e.id, f.people.requester.id],
    );
    const d = await one(
      pool,
      "insert into private.deliveries(notification_id,user_id,channel,status,email_provider,email_provider_scope) values($1,$2,'email','accepted','ses',$3) returning id",
      [n.id, f.people.requester.id, scope],
    );
    const a = await one(
      pool,
      "insert into private.email_provider_attempts(id,delivery_id,provider_scope,recipient,content_hash,provider_id,health_outcome) values(gen_random_uuid(),$1,$2,$3,$4,'synthetic-cleanup','accepted') returning observation_revision",
      [d.id, scope, f.people.requester.email, "0".repeat(64)],
    );
    await pool.query(
      "insert into private.email_provider_health(source_key,source_revision,outcome) values($1,$2,'accepted')",
      [key, a.observation_revision],
    );
    await worker.query("begin");
    const {
      rows: [{ pid }],
    } = await worker.query("select pg_backend_pid() pid");
    await worker.query(
      "select id from private.deliveries where id=$1 for update",
      [d.id],
    );
    cleanup = cleanupRefundFixture(f);
    void cleanup.catch(() => {});
    await blockedBy(pid);
    await worker.query("set local lock_timeout='1500ms'");
    expect(
      (
        await worker.query(
          "select source_key from private.email_provider_health where source_key=$1 for update",
          [key],
        )
      ).rowCount,
    ).toBe(1);
    await worker.query("commit");
    await cleanup;
    expect(
      await one(
        pool,
        "select source_key from private.email_provider_health where source_key=$1",
        [key],
      ),
    ).toBeUndefined();
  } finally {
    await worker.query("rollback");
    worker.release();
    if (cleanup) await cleanup;
    else await cleanupRefundFixture(f);
  }
}, 30000);
