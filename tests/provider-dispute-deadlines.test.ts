import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { providerDeadlineState } from "@pitchside/contracts/provider-dispute-deadlines";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import {
  scheduleProviderDisputeDeadlines,
  providerDeadlineContext,
} from "../apps/api/src/payments/provider-dispute-deadlines.ts";
import {
  balanceContext,
  recordDisputeBalances,
  readProviderBalances,
} from "../apps/api/src/payments/provider-balances.ts";
import fs from "node:fs";
import { parse } from "dotenv";
import pg from "pg";
import { deliverClaimedEmail } from "../apps/api/src/events.ts";
import { beforeAll, afterAll, it, expect, describe, vi } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  receiveProviderEvent,
  verifyProviderEvent,
} from "../apps/api/src/payments/stripe-webhook.ts";
import { processProviderEvents } from "../apps/api/src/payments/provider-events.ts";
import {
  disputeEvent,
  chargebackContext,
} from "../apps/api/src/payments/provider-disputes.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { totp } from "./helpers/totp.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
const tag = randomUUID(),
  people: Record<string, any> = {},
  jobs: string[] = [],
  bookings: string[] = [],
  eventIds: string[] = [];
const stripe = new Stripe("sk_test_offline_signature_only");
let slot = 800,
  seq = Math.floor(Date.now() / 1000);
async function fixture(db: DB = pool) {
  const j = (await one(
    db,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status) values($1,$1,$2,'Rugby','Dublin','Synthetic ground',now()+($3*interval '1 day'),now()+($3*interval '1 day')-interval '30 minutes',now()+($3*interval '1 day')+interval '2 hours','filled') returning *",
    [people.requester.id, `Deadline QA ${tag}`, ++slot],
  ))!;
  const q = (await one(
    db,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'QA practitioner','accepted',1) returning id",
    [j.id, people.practitioner.id],
  ))!;
  const b = (await one(
    db,
    "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,payment_provider,fee,starts_at,ends_at,identity_revealed_at) select id,$2,$3,$4,$3,'confirmed','paid','stripe_test',16000,arrival_at,ends_at,now() from public.jobs where id=$1 returning *",
    [j.id, q.id, people.requester.id, people.practitioner.id],
  ))!;
  const a = (await one(
    db,
    "insert into private.payment_attempts(booking_id,provider_object_id,amount,currency,status) values($1,$2,17500,'eur','succeeded') returning *",
    [b.id, `pi_qa_${randomUUID().replaceAll("-", "")}`],
  ))!;
  await db.query(
    "insert into public.payments(booking_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'fixture',17500,'paid','stripe_test',$3)",
    [b.id, b.payer_id, `stripe_test:${a.provider_object_id}:captured`],
  );
  if (db === pool) {
    jobs.push(j.id);
    bookings.push(b.id);
  }
  return { b, a };
}
function envelope(
  f: any,
  status = "needs_response",
  type = "charge.dispute.created",
  patch: any = {},
) {
  const id = `evt_qa_${randomUUID().replaceAll("-", "")}`;
  eventIds.push(id);
  return {
    id,
    object: "event",
    type,
    created: ++seq,
    livemode: false,
    data: {
      object: {
        id: `du_qa_${randomUUID().replaceAll("-", "")}`,
        object: "dispute",
        charge: "ch_synthetic",
        payment_intent: f.a.provider_object_id,
        amount: 17500,
        currency: "eur",
        status,
        evidence_details: { due_by: Math.floor(Date.now() / 1000) + 86400 },
        ...patch,
      },
    },
  };
}
async function send(e: any) {
  const raw = JSON.stringify(e),
    secret = process.env.STRIPE_WEBHOOK_SECRET!;
  return receiveProviderEvent(
    Buffer.from(raw),
    stripe.webhooks.generateTestHeaderString({ payload: raw, secret }),
    secret,
  );
}
async function run(e: any) {
  await send(e);
  await processProviderEvents();
}
async function snapshot(id: string) {
  return one(pool, "select * from private.provider_disputes where id=$1", [id]);
}
async function notes(id: string) {
  return rows(
    pool,
    "select * from private.outbox where metadata->>'dispute_id'=$1 and event_type not in('chargeback.deadline_reminder','chargeback.deadline_passed') order by created_at",
    [id],
  );
}
async function api(path: string, who = "admin", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(people[who] ? { Authorization: `Bearer ${people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(() => waitForSharedIPBudget({ api: 100, auth: 6, mfa: 3 }), 65000);
beforeAll(async () => {
  for (const name of ["requester", "practitioner", "admin"]) {
    const email = `deadline-${name}-${tag}@example.test`,
      password = localDemoPassword();
    const a = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(a.error).toBeNull();
    const id = a.data.user!.id;
    await pool.query(
      "insert into public.profiles(id,email,full_name,is_admin,is_practitioner,verification_status) values($1,$2,$3,$4,$5,'verified')",
      [
        id,
        email,
        `Deadline QA ${name}`,
        name === "admin",
        name === "practitioner",
      ],
    );
    const c = createAuthClient(),
      l = await c.auth.signInWithPassword({ email, password });
    expect(l.error).toBeNull();
    let token = l.data.session!.access_token;
    if (name === "admin") {
      people.password = { id, token };
      const m = await c.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "Deadline QA",
      });
      expect(m.error).toBeNull();
      const v = await c.auth.mfa.challengeAndVerify({
        factorId: m.data!.id,
        code: totp(m.data!.totp.secret),
      });
      expect(v.error).toBeNull();
      token = v.data!.access_token;
    }
    people[name] = { id, email, token };
  }
}, 30000);
afterAll(async () => {
  const captures = new Set<string>();
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or resource_id=any($3::uuid[]) or actor_id=any($3::uuid[]) or metadata->>'provider_event_id'=any($2::text[]) or metadata->>'dispute_id' in(select id from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[]))) for update",
        [
          bookings,
          eventIds,
          [people.requester.id, people.practitioner.id, people.admin.id],
        ],
      )
    ).map((x: any) => x.id);
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where (n.event_id=any($1::uuid[]) or n.user_id=any($2::uuid[])) and d.smtp_message_id is not null",
      [es, [people.requester.id, people.practitioner.id, people.admin.id]],
    )) {
      const c = await findLocalCapture(d);
      if (c.outcome === "matched") captures.add(c.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [es],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where resource_id in(select id from public.cases where booking_id=any($1::uuid[]))",
      [bookings],
    );
    await db.query(
      "delete from private.provider_balance_entries where dispute_id in(select id from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[])))",
      [bookings],
    );
    await db.query(
      "delete from private.schedule_receipts where split_part(key,':',1)='chargeback.deadline' and split_part(key,':',2) in(select id from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[])))",
      [bookings],
    );
    await db.query(
      "delete from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[]))",
      [bookings],
    );
    await db.query(
      "delete from private.provider_events where id=any($1::text[])",
      [eventIds],
    );
    await db.query(
      "delete from public.cases where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query(
      "delete from private.payment_attempts where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query(
      "delete from public.payments where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query("delete from public.bookings where id=any($1::uuid[])", [
      bookings,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    const userIds = [
      people.requester.id,
      people.practitioner.id,
      people.admin.id,
    ];
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where user_id=any($1::uuid[]))",
      [userIds],
    );
    await db.query(
      "delete from public.notifications where user_id=any($1::uuid[])",
      [userIds],
    );
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($1::uuid[])",
      [userIds],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      [people.requester.id, people.practitioner.id, people.admin.id],
    ]);
  });
  for (const who of ["requester", "practitioner", "admin"])
    await authAdmin.auth.admin.deleteUser(people[who].id);
  await deleteLocalCaptures(captures);
}, 30000);
async function deadlineFixture(db: DB, hours = 48) {
  const f = await fixture(db),
    e = envelope(f, "needs_response", "charge.dispute.created", {
      evidence_details: {
        due_by: Math.floor(Date.now() / 1000) + hours * 3600,
      },
    });
  const raw = JSON.stringify(e),
    secret = process.env.STRIPE_WEBHOOK_SECRET!,
    v = verifyProviderEvent(
      Buffer.from(raw),
      stripe.webhooks.generateTestHeaderString({ payload: raw, secret }),
      secret,
    );
  if (db === pool) await run(e);
  else
    expect(
      await disputeEvent(
        db,
        {
          id: e.id,
          event_type: e.type,
          event_created: e.created,
          payload: v.payload,
        },
        f.a,
        f.b,
      ),
    ).toBeNull();
  return {
    ...f,
    e,
    d: (await one(db, "select * from private.provider_disputes where id=$1", [
      e.data.object.id,
    ]))!,
  };
}
async function inFixture(fn: (db: DB, f: any) => Promise<void>, hours = 48) {
  const db = await pool.connect();
  await db.query("begin");
  try {
    await fn(db, await deadlineFixture(db, hours));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function notices(db: DB, id: string) {
  return rows(
    db,
    "select * from private.outbox where metadata->>'dispute_id'=$1 and event_type in('chargeback.deadline_reminder','chargeback.deadline_passed') order by created_at,id",
    [id],
  );
}
async function move(
  db: DB,
  id: string,
  hours: number,
  revision = false,
  status = "needs_response",
) {
  await db.query(
    "update private.provider_disputes set evidence_due_at=date_trunc('second',clock_timestamp())+($2*interval '1 hour'),revision=revision+case when $3 then 1 else 0 end,status=$4 where id=$1",
    [id, hours, revision, status],
  );
}
describe("Provider evidence deadline lifecycle", () => {
  it("uses exact response states and deadline boundaries without predicting a provider outcome", () => {
    const now = new Date("2026-12-01T12:00:00Z"),
      row = { status: "needs_response", evidence_due_at: now };
    expect(providerDeadlineState(row, now)).toBe("overdue");
    for (const [hours, phase] of [
      [0.001, "24h"],
      [24, "24h"],
      [24.001, "72h"],
      [72, "72h"],
      [72.001, "scheduled"],
    ] as const)
      expect(
        providerDeadlineState(
          { ...row, evidence_due_at: new Date(+now + hours * 3600000) },
          now,
        ),
      ).toBe(phase);
    expect(providerDeadlineState({ ...row, evidence_due_at: null }, now)).toBe(
      "missing",
    );
    for (const status of [
      "under_review",
      "warning_under_review",
      "appeal_under_review",
      "won",
      "lost",
      "prevented",
      "warning_closed",
    ])
      expect(providerDeadlineState({ ...row, status }, now)).toBe(
        "not_required",
      );
    for (const status of [
      "needs_response",
      "warning_needs_response",
      "appeal_needs_response",
    ])
      expect(providerDeadlineState({ ...row, status }, now)).toBe("overdue");
  });
  it("deduplicates a due window and records the exact provider revision, deadline and current administrators", async () =>
    inFixture(async (db, f) => {
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(1);
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(0);
      const es = await notices(db, f.d.id);
      expect(es).toHaveLength(1);
      expect(es[0].metadata).toMatchObject({
        dispute_id: f.d.id,
        dispute_revision: f.d.revision,
        evidence_due_at: f.d.evidence_due_at.toISOString(),
        deadline_phase: "72h",
        policy_version: policy.providerDisputeDeadlinePolicyVersion,
      });
      expect(es[0].recipient_ids).toContain(people.admin.id);
      expect(es[0].recipient_ids).not.toContain(people.requester.id);
      expect(es[0].recipient_ids).not.toContain(people.practitioner.id);
      expect(
        (await providerDeadlineContext(db, es[0], people.admin.id))?.href,
      ).toBe(`/admin?tab=cases&q=${f.d.case_id}`);
    }));
  it("emits only the current urgency after downtime and never replays missed windows", async () =>
    inFixture(async (db, f) => {
      await move(db, f.d.id, -1);
      await scheduleProviderDisputeDeadlines(db, f.d.id);
      await scheduleProviderDisputeDeadlines(db, f.d.id);
      expect(await notices(db, f.d.id)).toMatchObject([
        {
          event_type: "chargeback.deadline_passed",
          metadata: { deadline_phase: "overdue" },
        },
      ]);
      expect(
        await one(
          db,
          "select status,payment_status,payout_status from public.bookings where id=$1",
          [f.b.id],
        ),
      ).toMatchObject({
        status: "disputed",
        payment_status: "paid",
        payout_status: "paused",
      });
      expect(
        (
          await one(
            db,
            "select status from private.provider_disputes where id=$1",
            [f.d.id],
          )
        ).status,
      ).toBe("needs_response");
    }));
  it("invalidates earlier-window notices when time advances and emits each later phase once", async () =>
    inFixture(async (db, f) => {
      await scheduleProviderDisputeDeadlines(db, f.d.id);
      const first = (await notices(db, f.d.id))[0];
      await move(db, f.d.id, 12);
      await scheduleProviderDisputeDeadlines(db, f.d.id);
      expect(
        await providerDeadlineContext(db, first, people.admin.id),
      ).toBeNull();
      await move(db, f.d.id, -1);
      await scheduleProviderDisputeDeadlines(db, f.d.id);
      await scheduleProviderDisputeDeadlines(db, f.d.id);
      expect(
        (await notices(db, f.d.id))
          .map((e) => e.metadata.deadline_phase)
          .sort(),
      ).toEqual(["24h", "72h", "overdue"]);
    }));
  it("suppresses obsolete revisions, corrected deadlines, submitted responses, terminal statuses and wrong recipients", async () =>
    inFixture(async (db, f) => {
      await scheduleProviderDisputeDeadlines(db, f.d.id);
      const e = (await notices(db, f.d.id))[0];
      expect(
        await providerDeadlineContext(db, e, people.requester.id),
      ).toBeNull();
      expect(
        await providerDeadlineContext(
          db,
          { ...e, resource_id: randomUUID() },
          people.admin.id,
        ),
      ).toBeNull();
      expect(
        await providerDeadlineContext(
          db,
          { ...e, metadata: { ...e.metadata, policy_version: "obsolete" } },
          people.admin.id,
        ),
      ).toBeNull();
      for (const status of [
        "under_review",
        "warning_under_review",
        "appeal_under_review",
        "won",
        "lost",
        "prevented",
        "warning_closed",
      ]) {
        await db.query(
          "update private.provider_disputes set status=$2 where id=$1",
          [f.d.id, status],
        );
        expect(
          await providerDeadlineContext(db, e, people.admin.id),
        ).toBeNull();
        expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(0);
      }
      await move(db, f.d.id, 48, true);
      expect(await providerDeadlineContext(db, e, people.admin.id)).toBeNull();
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(1);
      await move(db, f.d.id, 240, true);
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(0);
    }));
  it("defers missing or distant deadlines and does not consume a receipt when no active administrator exists", async () =>
    inFixture(async (db, f) => {
      await db.query(
        "update private.provider_disputes set evidence_due_at=null where id=$1",
        [f.d.id],
      );
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(0);
      await move(db, f.d.id, 100);
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(0);
      await move(db, f.d.id, 12);
      await db.query("savepoint admin_absence");
      await db.query(
        "update public.profiles set is_admin=false where is_admin",
      );
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(0);
      await db.query("rollback to savepoint admin_absence");
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(1);
    }));
  it("binds reminders to real signed snapshot revisions and leaves service settlement unchanged", async () => {
    const f = await deadlineFixture(pool, 12);
    // The background scheduler can own the SKIP LOCKED row. Observe its
    // committed notice instead of assuming our scheduler call owned the work.
    await expect
      .poll(
        async () => {
          await transaction((db) =>
            scheduleProviderDisputeDeadlines(db, f.d.id),
          );
          return (await notices(pool, f.d.id)).some(
            (e) => e.metadata.dispute_revision === 1,
          );
        },
        { timeout: 10000 },
      )
      .toBe(true);
    const old = (await notices(pool, f.d.id)).find(
        (e) => e.metadata.dispute_revision === 1,
      ),
      updated = envelope(f, "under_review", "charge.dispute.updated", {
        id: f.d.id,
        evidence_details: { due_by: f.e.data.object.evidence_details.due_by },
      });
    await run(updated);
    expect(
      await providerDeadlineContext(pool, old, people.admin.id),
    ).toBeNull();
    expect(
      await transaction((db) => scheduleProviderDisputeDeadlines(db, f.d.id)),
    ).toBe(0);
    const next = envelope(
      f,
      "appeal_needs_response",
      "charge.dispute.updated",
      {
        id: f.d.id,
        evidence_details: { due_by: Math.floor(Date.now() / 1000) + 3600 },
      },
    );
    await run(next);
    await expect
      .poll(
        async () => {
          await transaction((db) =>
            scheduleProviderDisputeDeadlines(db, f.d.id),
          );
          return (await notices(pool, f.d.id)).map(
            (x) => x.metadata.dispute_revision,
          );
        },
        { timeout: 10000 },
      )
      .toEqual(expect.arrayContaining([1, 3]));
    expect(
      (
        await one(
          pool,
          "select payout_status from public.bookings where id=$1",
          [f.b.id],
        )
      ).payout_status,
    ).toBe("paused");
  });
  it("serializes competing scheduler transactions to one reminder receipt", async () => {
    const f = await deadlineFixture(pool, 12);
    await Promise.all([
      transaction((db) => scheduleProviderDisputeDeadlines(db, f.d.id)),
      transaction((db) => scheduleProviderDisputeDeadlines(db, f.d.id)),
    ]);
    expect(await notices(pool, f.d.id)).toHaveLength(1);
  });
  it("skips locked disputes without blocking the scheduler and retries them on a later cycle", async () => {
    const f = await deadlineFixture(pool, 240),
      lock = await pool.connect();
    try {
      await lock.query("begin");
      await move(lock, f.d.id, 12);
      expect(
        await transaction((db) => scheduleProviderDisputeDeadlines(db, f.d.id)),
      ).toBe(0);
      await lock.query("commit");
    } finally {
      await lock.query("rollback");
      lock.release();
    }
    await transaction((db) => scheduleProviderDisputeDeadlines(db, f.d.id));
    expect(await notices(pool, f.d.id)).toHaveLength(1);
  });
  it("makes progress past 100 already-receipted earlier disputes", async () =>
    inFixture(async (db, f) => {
      for (let i = 0; i < 100; i++) {
        const id = `du_deadline_batch_${randomUUID().replaceAll("-", "")}`,
          c = await one(
            db,
            "insert into public.cases(booking_id,category,description,source) values($1,'chargeback_review','Synthetic deadline batch','provider') returning id",
            [f.b.id],
          );
        await db.query(
          "insert into private.provider_disputes(id,attempt_id,case_id,charge_id,amount,currency,status,evidence_due_at,last_event_at,last_event_id) values($1,$2,$3,'ch_deadline_batch',17500,'eur','needs_response',clock_timestamp()+interval '1 hour',1,'evt_deadline_batch')",
          [id, f.a.id, c.id],
        );
        await db.query(
          "insert into private.schedule_receipts(key) values($1)",
          [
            `chargeback.deadline:${id}:1:24h:${policy.providerDisputeDeadlinePolicyVersion}`,
          ],
        );
      }
      expect(await scheduleProviderDisputeDeadlines(db)).toBe(1);
      expect(await notices(db, f.d.id)).toHaveLength(1);
    }));
  it("rolls back the receipt if its notification intent cannot commit", async () =>
    inFixture(async (db, f) => {
      await db.query("savepoint failed_deadline");
      const original = db.query.bind(db),
        spy = vi.spyOn(db, "query").mockImplementation(((...args: any[]) => {
          if (
            typeof args[0] === "string" &&
            args[0].includes("insert into private.outbox") &&
            args[1]?.includes("chargeback.deadline_reminder")
          )
            throw new Error("injected deadline failure");
          return (original as any)(...args);
        }) as any);
      try {
        await expect(
          scheduleProviderDisputeDeadlines(db, f.d.id),
        ).rejects.toThrow("injected");
      } finally {
        spy.mockRestore();
        await db.query("rollback to savepoint failed_deadline");
      }
      expect(await notices(db, f.d.id)).toHaveLength(0);
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(1);
    }));
  it("shows live due/overdue/missing deadline filters to MFA admins and denies other identities", async () => {
    const f = await deadlineFixture(pool, 12),
      query = `&q=${f.d.id}`;
    const due = await api("/admin/queues/cases?filter=provider_due" + query);
    expect(due.status).toBe(200);
    expect(due.data.items).toMatchObject([
      { id: f.d.case_id, evidence_deadline_state: "24h" },
    ]);
    await move(pool, f.d.id, -1, true);
    const overdue = await api(
      "/admin/queues/cases?filter=provider_overdue" + query,
    );
    expect(overdue.data.total).toBe(1);
    expect(overdue.data.items[0].evidence_deadline_state).toBe("overdue");
    expect(
      (await api("/admin/queues/cases?filter=provider_due" + query)).data.total,
    ).toBe(0);
    await pool.query(
      "update private.provider_disputes set evidence_due_at=null,revision=revision+1 where id=$1",
      [f.d.id],
    );
    expect(
      (
        await api(
          "/admin/queues/cases?filter=provider_missing_deadline" + query,
        )
      ).data.total,
    ).toBe(1);
    for (const who of ["requester", "practitioner", "password", "anonymous"])
      expect(
        (await api("/admin/queues/cases?filter=provider_due", who)).status,
      ).toBe(who === "anonymous" ? 401 : 403);
  });
  it("captures current reminder and overdue email, with exact private case links and no customer recipients", async () => {
    const f = await deadlineFixture(pool, 12);
    await transaction((db) => scheduleProviderDisputeDeadlines(db, f.d.id));
    const reminder = (await notices(pool, f.d.id))[0];
    await waitForNotificationCapture(reminder.id, people.admin.id);
    await move(pool, f.d.id, -1, true);
    await transaction((db) => scheduleProviderDisputeDeadlines(db, f.d.id));
    const overdue = (await notices(pool, f.d.id)).find(
      (e) => e.event_type === "chargeback.deadline_passed",
    );
    await waitForNotificationCapture(overdue.id, people.admin.id);
    expect(
      (await providerDeadlineContext(pool, overdue, people.admin.id))?.body,
    ).toContain("does not decide");
    expect(
      await rows(
        pool,
        "select id from public.notifications where event_id=any($1::uuid[]) and user_id=any($2::uuid[])",
        [
          [reminder.id, overdue.id],
          [people.requester.id, people.practitioner.id],
        ],
      ),
    ).toHaveLength(0);
  }, 40000);
  it("suppresses a claimed deadline email when the response is submitted before SMTP", async () => {
    const f = await deadlineFixture(pool, 48);
    await transaction((db) => scheduleProviderDisputeDeadlines(db, f.d.id));
    const event = (await notices(pool, f.d.id))[0];
    let delivery: any;
    await transaction(async (db) => {
      await db.query("select id from private.outbox where id=$1 for update", [
        event.id,
      ]);
      await db.query(
        "update private.outbox set processed_at=now() where id=$1",
        [event.id],
      );
      const n = await one(
        db,
        "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Evidence deadline','Review private case','/admin?tab=cases','URGENT') on conflict(event_id,user_id) do update set title=excluded.title returning id",
        [event.id, people.admin.id],
      );
      delivery = await one(
        db,
        "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,$3,now(),now()+interval '60 seconds') on conflict(notification_id,channel,delivery_role) do update set status='sending',claim_token=excluded.claim_token,claimed_at=excluded.claimed_at,lease_expires_at=excluded.lease_expires_at,smtp_started_at=null returning *",
        [n.id, people.admin.id, randomUUID()],
      );
    });
    await pool.query(
      "update private.provider_disputes set status='under_review',revision=revision+1 where id=$1",
      [f.d.id],
    );
    const sender = vi.fn();
    await deliverClaimedEmail(delivery, sender);
    expect(sender).not.toHaveBeenCalled();
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          delivery.id,
        ])
      ).status,
    ).toBe("suppressed");
  });
  it("uses the actual restricted runtime grants for scheduler receipts and outbox writes", async () => {
    const f = await deadlineFixture(pool, 240),
      runtime = new pg.Pool({
        connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
      }),
      db = await runtime.connect();
    try {
      await db.query("begin");
      await move(db, f.d.id, 12, true);
      expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(1);
      expect(await notices(db, f.d.id)).toHaveLength(1);
    } finally {
      await db.query("rollback");
      db.release();
      await runtime.end();
    }
  });
});
it("suppresses a queued reminder when the deadline passes with no new provider revision", async () =>
  inFixture(async (db, f) => {
    await db.query(
      "update private.provider_disputes set evidence_due_at=date_trunc('second',clock_timestamp())+interval '2 seconds' where id=$1",
      [f.d.id],
    );
    await scheduleProviderDisputeDeadlines(db, f.d.id);
    const reminder = (await notices(db, f.d.id))[0];
    expect(reminder.metadata.deadline_phase).toBe("24h");
    expect(
      await providerDeadlineContext(db, reminder, people.admin.id),
    ).not.toBeNull();
    await db.query(
      "select pg_sleep(greatest(0,extract(epoch from($1::timestamptz-clock_timestamp())))+0.05)",
      [reminder.metadata.evidence_due_at],
    );
    expect(
      await providerDeadlineContext(db, reminder, people.admin.id),
    ).toBeNull();
    expect(await scheduleProviderDisputeDeadlines(db, f.d.id)).toBe(1);
    const expired = (await notices(db, f.d.id)).find(
      (e) => e.event_type === "chargeback.deadline_passed",
    );
    expect(expired.metadata.dispute_revision).toBe(
      reminder.metadata.dispute_revision,
    );
    expect(
      await providerDeadlineContext(db, expired, people.admin.id),
    ).not.toBeNull();
  }));
