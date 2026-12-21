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
} from "../apps/api/src/support-cases.ts";
import {
  scheduleSupportResponses,
  supportOverdueContext,
  recordSupportReply,
} from "../apps/api/src/support-response.ts";
import { changeConversationState } from "../apps/api/src/conversation-lifecycle.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture;
const refs: string[] = [];
const runtime = runtimePool();
beforeAll(async () => {
  f = await createRefundFixture();
});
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
  await runtime.end();
  await pool.end();
});
const actor = (who = "admin") => ({
  ...f.people[who],
  mfa_verified: who === "admin",
});
const row = (id: string) =>
  one(pool, "select * from private.support_cases where id=$1", [id]);
async function make() {
  const c = await transaction((db) =>
    openAccountSupport(
      db,
      actor("requester"),
      "PRIVATE support deadline enquiry",
      randomUUID(),
    ),
  );
  refs.push(c.id);
  return c.id;
}
async function status(id: string, next: string) {
  const c = await row(id);
  return transaction((db) =>
    changeSupportCase(db, id, actor(), {
      action: "status",
      status: next,
      expected_version: c.version,
      reason: "PRIVATE staff reason for deadline review",
    }),
  );
}
async function message(id: string, who: string, key = randomUUID()) {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/conversations/${id}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${f.people[who].token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        body: "PRIVATE response deadline test reply",
        client_message_id: key,
      }),
    },
  );
  return { status: r.status, data: await r.json() };
}
async function due(id: string) {
  await pool.query(
    "update private.support_cases set response_due_at=clock_timestamp()-interval '1 second' where id=$1",
    [id],
  );
}
const overdue = (id: string, phase: number) =>
  one(
    pool,
    "select * from private.outbox where event_type='support.response_overdue' and resource_id=$1 and metadata->>'response_phase'=$2",
    [id, String(phase)],
  );
async function lifecycle(id: string, action: "close" | "reopen") {
  const c = await one(
    pool,
    "select lifecycle_version from public.conversations where id=$1",
    [id],
  );
  return transaction((db) =>
    changeConversationState(
      db,
      id,
      actor("requester"),
      action,
      c.lifecycle_version,
    ),
  );
}
it("snapshots a new response target and never postpones it for repeated requester messages or reassignment", async () => {
  const id = await make(),
    a = await row(id);
  expect(a.response_phase).toBe(1);
  expect(a.response_hours).toBe(24);
  expect(
    new Date(a.response_due_at).getTime() -
      new Date(a.response_started_at).getTime(),
  ).toBeCloseTo(86400000, -1);
  const phase = await one(
    pool,
    "select * from private.support_response_phases where case_id=$1",
    [id],
  );
  expect(phase.policy_version).toBe("draft-support-response-v1");
  expect((await message(id, "requester")).status).toBe(201);
  const c = await row(id);
  await transaction((db) =>
    changeSupportCase(db, id, actor(), {
      action: "assign",
      assigned_to: f.people.admin.id,
      expected_version: c.version,
      reason: "Assign without extending response deadline",
    }),
  );
  const b = await row(id);
  expect(b.response_due_at).toEqual(a.response_due_at);
  expect(b.response_phase).toBe(1);
});
it("advances only after a staff/requester handover and ignores duplicate or old released-message processing", async () => {
  const id = await make(),
    key = randomUUID(),
    staff = await message(id, "admin", key);
  expect(staff.status).toBe(201);
  const waiting = await row(id);
  expect(waiting.status).toBe("waiting_on_requester");
  expect(waiting.response_due_at).toBeNull();
  expect((await message(id, "admin", key)).data).toEqual(staff.data);
  expect((await row(id)).response_phase).toBe(waiting.response_phase);
  expect((await message(id, "requester")).status).toBe(201);
  const next = await row(id);
  expect(next.status).toBe("in_progress");
  expect(next.response_phase).toBe(waiting.response_phase + 1);
  expect(next.response_due_at).toBeTruthy();
  await transaction((db) => recordSupportReply(db, staff.data.id, id));
  expect((await row(id)).response_phase).toBe(next.response_phase);
  expect((await row(id)).status).toBe("in_progress");
  await status(id, "resolved");
  expect((await row(id)).response_due_at).toBeNull();
  expect((await message(id, "requester")).status).toBe(201);
  expect((await row(id)).status).toBe("open");
  expect(
    await rows(
      pool,
      "select * from private.support_response_phases where case_id=$1",
      [id],
    ),
  ).toHaveLength(3);
});
it("preserves remaining time across chat close/reopen and emits one safe administrator alert per active phase", async () => {
  const id = await make();
  await pool.query(
    "update private.support_cases set response_due_at=clock_timestamp()+interval '60 seconds' where id=$1",
    [id],
  );
  await lifecycle(id, "close");
  const paused = await row(id);
  expect(paused.response_due_at).toBeNull();
  expect(paused.response_paused_seconds).toBeGreaterThan(50);
  expect(await transaction((db) => scheduleSupportResponses(db, id))).toBe(0);
  await lifecycle(id, "reopen");
  const resumed = await row(id);
  expect(resumed.response_phase).toBe(paused.response_phase);
  expect(resumed.response_paused_seconds).toBeNull();
  expect(
    new Date(resumed.response_due_at).getTime() - Date.now(),
  ).toBeLessThanOrEqual(61000);
  await due(id);
  await Promise.all([
    transaction((db) => scheduleSupportResponses(db, id)),
    transaction((db) => scheduleSupportResponses(db, id)),
  ]);
  const e = await overdue(id, resumed.response_phase);
  expect(e).toBeTruthy();
  expect(
    await rows(
      pool,
      "select * from private.support_response_reminders where case_id=$1",
      [id],
    ),
  ).toHaveLength(1);
  const capture = await waitForNotificationCapture(e.id, f.people.admin.id);
  expect(capture.delivery.href).toBe(`/support-cases?id=${id}`);
  const mail = await (
    await fetch(`http://127.0.0.1:55424/api/v1/message/${capture.captureId}`)
  ).json();
  expect(JSON.stringify(mail)).not.toContain("PRIVATE");
  expect(
    await supportOverdueContext(pool, e, f.people.requester.id),
  ).toBeNull();
  const d = {
    event_id: e.id,
    user_id: f.people.admin.id,
    email: f.people.admin.email,
    category: "ADMIN",
    account_state: "active",
  };
  expect(await canReceive(pool, d, "email")).toBe(true);
  expect(await canReceive(pool, d, "push")).toBe(true);
  await lifecycle(id, "close");
  expect(await canReceive(pool, d, "email")).toBe(false);
  await lifecycle(id, "reopen");
  await transaction((db) => scheduleSupportResponses(db, id));
  expect(
    await rows(
      pool,
      "select * from private.support_response_reminders where case_id=$1",
      [id],
    ),
  ).toHaveLength(1);
  expect(await canReceive(pool, d, "email")).toBe(true);
  await message(id, "admin");
  expect(await canReceive(pool, d, "email")).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(false);
  await message(id, "requester");
  await due(id);
  await transaction((db) => scheduleSupportResponses(db, id));
  expect(
    await rows(
      pool,
      "select * from private.support_response_reminders where case_id=$1",
      [id],
    ),
  ).toHaveLength(2);
  expect(await canReceive(pool, d, "email")).toBe(false);
});
it("denies forged envelopes, revoked admin and requester access at delayed delivery and RLS reads", async () => {
  const id = await make();
  await due(id);
  await transaction((db) => scheduleSupportResponses(db, id));
  const e = await overdue(id, 1);
  await waitForNotificationCapture(e.id, f.people.admin.id);
  expect(await supportOverdueContext(pool, e, f.people.admin.id)).toBeTruthy();
  for (const patch of [
    { actor_id: f.people.admin.id },
    { resource_id: randomUUID() },
    { metadata: { response_phase: 2 } },
    { recipient_ids: [] },
  ])
    expect(
      await supportOverdueContext(pool, { ...e, ...patch }, f.people.admin.id),
    ).toBeNull();
  const visible = async () => {
    const response = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?event_id=eq.${e.id}`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${f.people.admin.token}`,
        },
      },
    );
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await visible()).toHaveLength(1);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect(await supportOverdueContext(pool, e, f.people.admin.id)).toBeNull();
    expect(await visible()).toHaveLength(0);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
  await pool.query(
    "delete from public.conversation_members where conversation_id=$1 and user_id=$2",
    [id, f.people.requester.id],
  );
  expect(await supportOverdueContext(pool, e, f.people.admin.id)).toBeNull();
  expect(await visible()).toHaveLength(0);
});
it("rolls back deadline receipts when the actual outbox write fails", async () => {
  const id = await make();
  await due(id);
  const name = `test_support_due_${randomUUID().replaceAll("-", "")}`;
  await pool.query(
    `alter table private.outbox add constraint ${name} check(resource_id<>'${id}'::uuid or event_type<>'support.response_overdue') not valid`,
  );
  try {
    await expect(
      transaction((db) => scheduleSupportResponses(db, id)),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await pool.query(`alter table private.outbox drop constraint ${name}`);
  }
  expect(
    await rows(
      pool,
      "select * from private.support_response_reminders where case_id=$1",
      [id],
    ),
  ).toHaveLength(0);
  await transaction((db) => scheduleSupportResponses(db, id));
  expect(await overdue(id, 1)).toBeTruthy();
});
it("skips locked conversations and does not alert after a concurrent staff reply wins", async () => {
  const id = await make();
  const lock = await pool.connect();
  try {
    await lock.query("begin");
    await lock.query(
      "select id from public.conversations where id=$1 for update",
      [id],
    );
    await due(id);
    expect(await transaction((db) => scheduleSupportResponses(db, id))).toBe(0);
    await lock.query("rollback");
  } finally {
    lock.release();
  }
  await message(id, "admin");
  await transaction((db) => scheduleSupportResponses(db, id));
  const c = await row(id);
  expect(c.status).toBe("waiting_on_requester");
  if (await overdue(id, 1))
    expect(
      await supportOverdueContext(
        pool,
        await overdue(id, 1),
        f.people.admin.id,
      ),
    ).toBeNull();
});
it("requires runtime receipts to remain immutable and browser roles cannot read them", async () => {
  const id = await make();
  expect((await runtime.query("select current_user role")).rows[0].role).toBe(
    "pitchside_api",
  );
  expect(
    (
      await runtime.query(
        "select * from private.support_response_phases where case_id=$1",
        [id],
      )
    ).rows,
  ).toHaveLength(1);
  for (const table of [
    "support_response_phases",
    "support_response_messages",
    "support_response_reminders",
  ]) {
    await expect(
      runtime.query(`delete from private.${table} where case_id=$1`, [id]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      transaction(async (db) => {
        await db.query("set local role authenticated");
        await db.query(`select * from private.${table}`);
      }),
    ).rejects.toMatchObject({ code: "42501" });
  }
  const view = await readSupportCase(pool, id, actor("requester"));
  expect(view.response_due_at).toBeTruthy();
  expect(view).not.toHaveProperty("response_paused_seconds");
});
it("does not let a full batch of inactive requester cases starve an eligible overdue case", async () => {
  const id = await make(),
    holder = await pool.connect(),
    staleRefs: string[] = [];
  const previous = await one(
    pool,
    "select verification_status from public.profiles where id=$1",
    [f.people.practitioner.id],
  );
  try {
    await holder.query("begin");
    await holder.query(
      "select id from public.conversations where id=$1 for update",
      [id],
    );
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [f.people.practitioner.id],
    );
    const stale = await rows(
      pool,
      "insert into public.conversations(kind) select 'support' from generate_series(1,101) returning id",
    );
    staleRefs.push(...stale.map((x) => x.id));
    refs.push(...staleRefs);
    await pool.query(
      "insert into private.support_cases(id,conversation_id,requester_id,response_started_at,response_due_at) select x,x,$2,clock_timestamp()-interval '2 days',clock_timestamp()-interval '1 day' from unnest($1::uuid[]) x",
      [stale.map((x) => x.id), f.people.practitioner.id],
    );
    await pool.query(
      "insert into public.conversation_members(conversation_id,user_id,access_kind) select x,$2,'participant' from unnest($1::uuid[]) x",
      [stale.map((x) => x.id), f.people.practitioner.id],
    );
    await due(id);
    await holder.query("rollback");
    await transaction((db) => scheduleSupportResponses(db));
    expect(await overdue(id, 1)).toBeTruthy();
    expect(
      await rows(
        pool,
        "select * from private.support_response_reminders where case_id=any($1::uuid[])",
        [stale.map((x) => x.id)],
      ),
    ).toHaveLength(0);
  } finally {
    await holder.query("rollback");
    holder.release();
    // Remove these exact fixture cases before restoring the test identity.
    await pool.query(
      "delete from public.conversations where id=any($1::uuid[])",
      [staleRefs],
    );
    await pool.query(
      "update public.profiles set verification_status=$2 where id=$1",
      [f.people.practitioner.id, previous.verification_status],
    );
  }
});
