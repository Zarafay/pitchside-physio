import { localDemoPassword } from "../scripts/lib/local-demo.ts";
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
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { totp } from "./helpers/totp.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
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
    [people.requester.id, `Dispute QA ${tag}`, ++slot],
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
    const email = `dispute-${name}-${tag}@example.test`,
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
        `Dispute QA ${name}`,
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
        friendlyName: "Dispute QA",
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
  const userIds = [
    people.requester.id,
    people.practitioner.id,
    people.admin.id,
  ];
  // Stop future fanout eligibility before draining any transactions that read
  // these synthetic profiles while they were active. Freeze commits separately.
  await pool.query(
    "update public.profiles set account_state='closing',is_admin=false where id=any($1::uuid[])",
    [userIds],
  );
  await transaction(async (db) => {
    // Match provider/scheduler lock order before removing their source rows.
    await db.query(
      "select id from private.provider_events where id=any($1::text[]) order by id for update",
      [eventIds],
    );
    await db.query(
      "select id from public.bookings where id=any($1::uuid[]) order by id for update",
      [bookings],
    );
    await db.query(
      "select id from public.jobs where id=any($1::uuid[]) order by id for update",
      [jobs],
    );
    // Fanout holds outbox rows until its notification inserts commit. Include
    // all messages addressed to fixture users, while deleting only owned events
    // below; unrelated operational history must survive test cleanup.
    await db.query(
      "select id from private.outbox where recipient_ids && $3::uuid[] or resource_id=any($1::uuid[]) or resource_id=any($3::uuid[]) or actor_id=any($3::uuid[]) or metadata->>'provider_event_id'=any($2::text[]) or metadata->>'dispute_id' in(select id from private.provider_disputes where attempt_id in(select id from private.payment_attempts where booking_id=any($1::uuid[]))) order by created_at,id for update",
      [bookings, eventIds, userIds],
    );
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
    ).map((x) => x.id);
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
describe("Signed provider dispute observations and holds", () => {
  it("retains minimal signed fields and rejects invalid signature, live object and conflicting event reuse", async () => {
    const f = await fixture(),
      e = envelope(f, "needs_response", "charge.dispute.created", {
        evidence: { customer_email_address: "PRIVATE" },
        metadata: { secret: "PRIVATE" },
        livemode: false,
      });
    await send(e);
    const p = (await one(
      pool,
      "select payload from private.provider_events where id=$1",
      [e.id],
    ))!.payload;
    expect(p.evidence).toBeUndefined();
    expect(p.metadata).toBeUndefined();
    expect(JSON.stringify(p)).not.toContain("PRIVATE");
    expect(p.evidence_due_by).toBe(e.data.object.evidence_details.due_by);
    expect(() =>
      verifyProviderEvent(
        Buffer.from("{}"),
        "invalid",
        process.env.STRIPE_WEBHOOK_SECRET!,
      ),
    ).toThrow();
    await expect(
      send({ ...e, data: { object: { ...e.data.object, livemode: true } } }),
    ).rejects.toThrow();
    await expect(
      send({ ...e, data: { object: { ...e.data.object, amount: 123 } } }),
    ).rejects.toThrow();
    await processProviderEvents();
  });
  it("creates one case and hold across duplicate callbacks and never changes the captured ledger", async () => {
    const f = await fixture(),
      e = envelope(f);
    await run(e);
    await send(e);
    await run({ ...e, id: envelope(f).id });
    const r = await snapshot(e.data.object.id);
    expect(r.revision).toBe(1);
    expect(await notes(r.id)).toHaveLength(1);
    const b = await one(pool, "select * from public.bookings where id=$1", [
      f.b.id,
    ]);
    expect(b.status).toBe("disputed");
    expect(b.payout_status).toBe("paused");
    expect(b.payment_status).toBe("paid");
    expect(b.starts_at).toEqual(f.b.starts_at);
    expect(b.schedule_version).toBe(f.b.schedule_version + 1);
    expect(
      await rows(pool, "select * from public.payments where booking_id=$1", [
        b.id,
      ]),
    ).toHaveLength(1);
  });
  it("closes with a guarded notification while retaining the unresolved case and financial hold", async () => {
    const f = await fixture(),
      e = envelope(f);
    await run(e);
    const opened = (await notes(e.data.object.id))[0];
    const closed = envelope(f, "won", "charge.dispute.closed", {
      id: e.data.object.id,
    });
    await run(closed);
    const r = await snapshot(e.data.object.id);
    expect(r.status).toBe("won");
    expect(r.revision).toBe(2);
    expect(await chargebackContext(pool, opened, people.admin.id)).toBeNull();
    const n = (await notes(r.id)).find(
      (x) => x.event_type === "chargeback.closed",
    );
    expect((await chargebackContext(pool, n, people.admin.id))!.body).toContain(
      "financial reconciliation remains required",
    );
    expect(
      (
        await one(pool, "select status from public.cases where id=$1", [
          r.case_id,
        ])
      ).status,
    ).toBe("open");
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
  it("accepts closed-before-open delivery and ignores the older snapshot without inventing a reopening", async () => {
    const f = await fixture(),
      old = envelope(f),
      closed = envelope(f, "lost", "charge.dispute.closed", {
        id: old.data.object.id,
      });
    await run(closed);
    await run(old);
    expect((await snapshot(old.data.object.id)).status).toBe("lost");
    expect((await notes(old.data.object.id)).map((x) => x.event_type)).toEqual([
      "chargeback.closed",
    ]);
  });
  it("holds ambiguous same-second changes and invalid mappings for review", async () => {
    const f = await fixture(),
      e = envelope(f);
    await run(e);
    const bad = envelope(f, "under_review", "charge.dispute.updated", {
      id: e.data.object.id,
    });
    bad.created = e.created;
    await run(bad);
    expect(
      (
        await one(
          pool,
          "select error from private.provider_events where id=$1",
          [bad.id],
        )
      ).error,
    ).toBe("ambiguous_dispute_order");
    expect((await snapshot(e.data.object.id)).status).toBe("needs_response");
    const changed = envelope(f, "needs_response", "charge.dispute.updated", {
      id: e.data.object.id,
      charge: "ch_wrong",
    });
    await run(changed);
    expect(
      (
        await one(
          pool,
          "select error from private.provider_events where id=$1",
          [changed.id],
        )
      ).error,
    ).toBe("dispute_mapping_mismatch");
  });
  it("defers before capture then processes after the matching capture arrives", async () => {
    const f = await fixture();
    await pool.query("delete from public.payments where booking_id=$1", [
      f.b.id,
    ]);
    const e = envelope(f);
    await run(e);
    expect(await snapshot(e.data.object.id)).toBeUndefined();
    expect(
      (
        await one(
          pool,
          "select status from private.payment_attempts where id=$1",
          [f.a.id],
        )
      ).status,
    ).toBe("review_required");
    expect(
      (
        await one(
          pool,
          "select error from private.provider_events where id=$1",
          [e.id],
        )
      ).error,
    ).toBe("dispute_before_capture");
    await pool.query(
      "insert into public.payments(booking_id,payer_id,kind,amount,status,provider,idempotency_key) values($1,$2,'fixture',17500,'paid','stripe_test',$3)",
      [f.b.id, f.b.payer_id, `stripe_test:${f.a.provider_object_id}:captured`],
    );
    await pool.query(
      "update private.provider_events set next_attempt_at=now() where id=$1",
      [e.id],
    );
    await processProviderEvents();
    expect((await snapshot(e.data.object.id)).status).toBe("needs_response");
  });
  it("preserves a prior paid payout and permits explicit later appeal without assuming funds recovery", async () => {
    const f = await fixture();
    await pool.query(
      "update public.bookings set payout_status='paid' where id=$1",
      [f.b.id],
    );
    const e = envelope(f, "lost", "charge.dispute.closed");
    await run(e);
    await run(
      envelope(f, "appeal_needs_response", "charge.dispute.updated", {
        id: e.data.object.id,
      }),
    );
    expect((await snapshot(e.data.object.id)).status).toBe(
      "appeal_needs_response",
    );
    expect(
      (
        await one(
          pool,
          "select payout_status from public.bookings where id=$1",
          [f.b.id],
        )
      ).payout_status,
    ).toBe("paid");
  });
  it("isolates notification audience, rejects stale revisions and rechecks administrator status", async () => {
    const f = await fixture(),
      e = envelope(f);
    await run(e);
    const n = (await notes(e.data.object.id))[0];
    expect(await chargebackContext(pool, n, people.requester.id)).toBeNull();
    expect(
      await chargebackContext(
        pool,
        { ...n, metadata: { ...n.metadata, dispute_revision: 999 } },
        people.admin.id,
      ),
    ).toBeNull();
    await transaction(async (db) => {
      await db.query("update public.profiles set is_admin=false where id=$1", [
        people.admin.id,
      ]);
      expect(await chargebackContext(db, n, people.admin.id)).toBeNull();
      await db.query("update public.profiles set is_admin=true where id=$1", [
        people.admin.id,
      ]);
    });
  });
  it("exposes minimal dispute context only through the MFA admin queue and blocks simulator settlement", async () => {
    const f = await fixture(),
      e = envelope(f);
    await run(e);
    const r = await snapshot(e.data.object.id);
    for (const who of ["guest", "password", "requester", "practitioner"])
      expect((await api("/admin/queues/cases", who)).status).toBe(
        who === "guest" ? 401 : 403,
      );
    const page = await api("/admin/queues/cases?q=" + r.case_id);
    expect(page.status).toBe(200);
    expect(page.data.items[0].provider_dispute_status).toBe("needs_response");
    expect(page.data.items[0].evidence_due_at).toBeTruthy();
    expect(page.data.items[0].evidence).toBeUndefined();
    const resolve = await api("/admin/cases/" + r.case_id, "admin", "POST", {
      action: "resume",
      resolution: "Synthetic reconciliation attempt",
    });
    expect(resolve.status).toBe(409);
    expect(resolve.data.error).toContain("Provider-funded cases");
  });
  it("delivers exact admin inbox/email and suppresses an obsolete opened notice at fanout", async () => {
    const f = await fixture(),
      e = envelope(f);
    await run(e);
    await run(
      envelope(f, "won", "charge.dispute.closed", { id: e.data.object.id }),
    );
    await processEvents();
    for (let n = 0; n < 6; n++) await deliverEmails();
    const ns = await notes(e.data.object.id);
    const old = ns.find((x) => x.event_type === "chargeback.opened"),
      current = ns.find((x) => x.event_type === "chargeback.closed");
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.notifications where event_id=$1",
          [old.id],
        )
      ).n,
    ).toBe(0);
    await waitForNotificationCapture(current.id, people.admin.id);
  });
  it("rolls back the case, hold and dispute receipt when notification persistence fails", async () => {
    const db = await pool.connect();
    await db.query("begin");
    try {
      const f = await fixture(db),
        e = envelope(f);
      const sanitized = verifyProviderEvent(
        Buffer.from(JSON.stringify(e)),
        stripe.webhooks.generateTestHeaderString({
          payload: JSON.stringify(e),
          secret: process.env.STRIPE_WEBHOOK_SECRET!,
        }),
        process.env.STRIPE_WEBHOOK_SECRET!,
      );
      await db.query(
        "alter table private.outbox add constraint qa_dispute_outbox_failure check(event_type not like 'chargeback.%') not valid",
      );
      await db.query("savepoint failure");
      await expect(
        disputeEvent(
          db,
          {
            id: e.id,
            event_type: e.type,
            event_created: e.created,
            payload: sanitized.payload,
          },
          f.a,
          f.b,
        ),
      ).rejects.toThrow();
      await db.query("rollback to savepoint failure");
      expect(
        await one(db, "select id from private.provider_disputes where id=$1", [
          e.data.object.id,
        ]),
      ).toBeUndefined();
      expect(
        (
          await one(
            db,
            "select payout_status from public.bookings where id=$1",
            [f.b.id],
          )
        ).payout_status,
      ).toBe(f.b.payout_status);
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
  it("denies direct client access to provider dispute records", async () => {
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query("set local role authenticated");
      await expect(
        db.query("select * from private.provider_disputes"),
      ).rejects.toThrow();
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
});

it("suppresses claimed admin email after a newer dispute revision", async () => {
  const f = await fixture(),
    e = envelope(f);
  await run(e);
  const event = (await notes(e.data.object.id))[0];
  let delivery: any;
  await transaction(async (db) => {
    await db.query("update private.outbox set processed_at=now() where id=$1", [
      event.id,
    ]);
    const n = (await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Dispute','Review case','/admin?tab=cases','URGENT') returning id",
      [event.id, people.admin.id],
    ))!;
    delivery = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,$3,now(),now()+interval '60 seconds') returning *",
      [n.id, people.admin.id, randomUUID()],
    );
  });
  await run(
    envelope(f, "won", "charge.dispute.closed", { id: e.data.object.id }),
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
it("takes the booking lock before the attempt while a preparation transaction owns the booking", async () => {
  const f = await fixture(),
    e = envelope(f);
  await send(e);
  const db = await pool.connect();
  await db.query("begin");
  let pending: Promise<any> | undefined;
  try {
    const pid = (await one(db, "select pg_backend_pid() pid"))!.pid;
    await db.query("select 1 from public.bookings where id=$1 for update", [
      f.b.id,
    ]);
    pending = processProviderEvents();
    let blocked = false;
    for (let i = 0; i < 100; i++) {
      blocked = !!(await one(
        pool,
        "select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
        [pid],
      ));
      if (blocked) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(blocked).toBe(true);
    await db.query("set local lock_timeout='200ms'");
    await db.query(
      "select 1 from private.payment_attempts where id=$1 for update",
      [f.a.id],
    );
    await db.query("commit");
    await pending;
    expect((await snapshot(e.data.object.id)).status).toBe("needs_response");
  } finally {
    await db.query("rollback");
    db.release();
    await pending;
  }
});
it("persists dispute observation and notification under restricted runtime grants", async () => {
  const f = await fixture(),
    e = envelope(f),
    runtime = new pg.Pool({
      connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
    }),
    db = await runtime.connect();
  await db.query("begin");
  try {
    const raw = JSON.stringify(e),
      v = verifyProviderEvent(
        Buffer.from(raw),
        stripe.webhooks.generateTestHeaderString({
          payload: raw,
          secret: process.env.STRIPE_WEBHOOK_SECRET!,
        }),
        process.env.STRIPE_WEBHOOK_SECRET!,
      );
    expect((await one(db, "select current_user name")).name).toBe(
      "pitchside_api",
    );
    await db.query("select 1 from public.bookings where id=$1 for update", [
      f.b.id,
    ]);
    await db.query(
      "select 1 from private.payment_attempts where id=$1 for update",
      [f.a.id],
    );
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
    expect(
      (
        await one(
          db,
          "select revision from private.provider_disputes where id=$1",
          [e.data.object.id],
        )
      ).revision,
    ).toBe(1);
  } finally {
    await db.query("rollback");
    db.release();
    await runtime.end();
  }
});
