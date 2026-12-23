import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { cleanupAccessReceiptFixtures } from "./helpers/access-receipt-cleanup.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { inventoryAdminRoutes } from "../scripts/admin-route-inventory.ts";
import Stripe from "stripe";
import nodemailer from "nodemailer";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { totp } from "./helpers/totp.ts";
import pg from "pg";
import { assertProjectDatabase } from "../apps/api/src/db-identity.ts";
import {
  preparePayment,
  StripeTestProvider,
  type PaymentProvider,
} from "../apps/api/src/payments/stripe-provider.ts";
import { processProviderEvents } from "../apps/api/src/payments/provider-events.ts";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
  canReceive,
  emit,
} from "../apps/api/src/events.ts";
import {
  schedule,
  scheduleBookingNotifications,
  expireOpportunities,
} from "../apps/api/src/scheduler.ts";
import { irelandToUTC } from "../packages/contracts/src/time.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { expirePayerRequests } from "../apps/api/src/routes-payers.ts";
import {
  payerNotificationContext,
  payerReady,
} from "../apps/api/src/payer-context.ts";
import { eligible } from "../apps/api/src/domain.ts";
import { refreshVerification } from "../apps/api/src/eligibility-review.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
const tokens: Record<string, string> = {},
  ids: Record<string, string> = {};
const made: string[] = [];
const roleAuditUsers: string[] = [],
  roleAuditOrgs: string[] = [];
const providerEventIds: string[] = [];
let first: any,
  qa: any,
  qb: any,
  bookingId: string,
  threadId: string,
  structuredMessageId: string;
let temporaryAdminId: string, adminFactorId: string, adminFactorSecret: string;
async function call(path: string, who = "", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function directRead(table: "profiles" | "notifications", who: string) {
  const response = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/${table}?select=id`,
    {
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY!,
        Authorization: `Bearer ${tokens[who]}`,
      },
    },
  );
  expect(response.status).toBe(200);
  return response.json();
}
async function createJob(days = 80, type = "fixture") {
  const start = new Date(Date.now() + days * 86400000),
    end = new Date(+start + 7200000),
    arrival = new Date(+start - 1800000);
  const r = await call("/v1/jobs", "club", "POST", {
    title: "QA synthetic fixture " + randomUUID().slice(0, 8),
    sport: "Rugby",
    county: "Dublin",
    venue: "Synthetic test ground",
    starts_at: start.toISOString(),
    ends_at: end.toISOString(),
    arrival_at: arrival.toISOString(),
    cover_type: type,
    profession: "Physiotherapist",
    description: "Synthetic automated test opportunity; no real booking.",
    duties: ["Pitchside first aid"],
    budget: 18000,
    contact_name: "Private contact",
    contact_phone: "Private phone",
  });
  expect(r.status).toBe(201);
  made.push(r.data.id);
  return r.data;
}
beforeAll(() => waitForSharedIPBudget(), 65000);
beforeAll(async () => {
  // Permit the retained development API to finish an observed source reload.
  let healthy = false;
  for (let i = 0; i < 50; i++) {
    try {
      healthy = (await fetch("http://127.0.0.1:4100/api/health")).ok;
    } catch {}
    if (healthy) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(
    healthy,
    "Start the local API/database before running integration tests",
  ).toBe(true);
  const adminEmail = `suite-admin-${randomUUID()}@example.test`;
  const createdAdmin = await authAdmin.auth.admin.createUser({
    email: adminEmail,
    password: localDemoPassword(),
    email_confirm: true,
  });
  expect(createdAdmin.error).toBeNull();
  temporaryAdminId = createdAdmin.data.user!.id;
  await pool.query(
    "insert into public.profiles(id,email,full_name,profession,is_admin,verification_status) values($1,$2,'Synthetic test administrator','Club organiser',true,'verified')",
    [temporaryAdminId, adminEmail],
  );
  for (const [role, email] of Object.entries({
    club: "club@example.test",
    a: "physio@example.test",
    b: "therapist@example.test",
    new: "new@example.test",
    admin: adminEmail,
  })) {
    const r = await call("/auth/login", "", "POST", {
      email,
      password: localDemoPassword(),
      native: true,
    });
    expect(r.status).toBe(200);
    tokens[role] = r.data.session.access_token;
    const me = await call("/v1/me", role);
    expect(me.status, me.data.error).toBe(200);
    ids[role] = me.data.id;
  }
  // Retain the original token to test that upgrading invalidates its AAL1 access.
  tokens.adminPassword = tokens.admin;
  const factor = await call("/auth/mfa/enroll", "admin", "POST", {
    name: "Temporary suite authenticator",
  });
  expect(factor.status, factor.data.error).toBe(201);
  adminFactorId = factor.data.id;
  adminFactorSecret = factor.data.secret;
  const verified = await call("/auth/mfa/verify", "admin", "POST", {
    factor_id: adminFactorId,
    code: totp(factor.data.secret),
    native: true,
  });
  expect(verified.status).toBe(200);
  tokens.admin = verified.data.session.access_token;
}, 30000);
afterAll(async () => {
  await transaction(async (db) => {
    await db.query(
      "select id from private.provider_events where id=any($1::text[]) for update",
      [providerEventIds],
    );
    await db.query(
      "delete from private.provider_events where id=any($1::text[])",
      [providerEventIds],
    );
    const ops = await rows(
      db,
      "select id from private.outbox where metadata->>'provider_event_id'=any($1::text[]) for update",
      [providerEventIds],
    );
    const es = ops.map((e) => e.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [es],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
  });
  for (const id of made)
    await transaction(async (db) => {
      const cs = await rows(
        db,
        "select id from public.conversations where job_id=$1",
        [id],
      );
      const refs = [
        id,
        ...(
          await rows(
            db,
            "select a.id from private.payment_attempts a join public.bookings b on b.id=a.booking_id where b.job_id=$1",
            [id],
          )
        ).map((a) => a.id),
        ...cs.map((c) => c.id),
        ...(
          await rows(db, "select id from public.bookings where job_id=$1", [id])
        ).map((b) => b.id),
      ];
      await db.query(
        "select id from private.outbox where resource_id=any($1::uuid[]) for update",
        [refs],
      );
      await db.query(
        "delete from private.deliveries where notification_id in(select n.id from public.notifications n join private.outbox e on e.id=n.event_id where e.resource_id=any($1::uuid[]))",
        [refs],
      );
      await db.query(
        "delete from public.notifications where event_id in(select id from private.outbox where resource_id=any($1::uuid[]))",
        [refs],
      );
      await db.query(
        "delete from private.outbox where resource_id=any($1::uuid[])",
        [refs],
      );
      for (const c of cs) {
        await db.query("delete from public.messages where conversation_id=$1", [
          c.id,
        ]);
        await db.query(
          "delete from public.conversation_members where conversation_id=$1",
          [c.id],
        );
      }
      await db.query("delete from public.conversations where job_id=$1", [id]);
      for (const t of ["reviews", "reschedule_requests", "cases", "payments"])
        await db.query(
          `delete from public.${t} where booking_id in(select id from public.bookings where job_id=$1)`,
          [id],
        );
      await db.query("delete from public.payments where job_id=$1", [id]);
      await db.query(
        "delete from private.provider_refunds where attempt_id in(select a.id from private.payment_attempts a join public.bookings b on b.id=a.booking_id where b.job_id=$1)",
        [id],
      );
      await db.query(
        "delete from private.payment_attempts where booking_id in(select id from public.bookings where job_id=$1)",
        [id],
      );
      await db.query("delete from public.bookings where job_id=$1", [id]);
      for (const t of ["quotes", "applications", "saved_jobs"])
        await db.query(`delete from public.${t} where job_id=$1`, [id]);
      await db.query("delete from public.jobs where id=$1", [id]);
    });
  if (roleAuditUsers.length) {
    await transaction(async (db) => {
      const refs = [...roleAuditUsers, ...roleAuditOrgs];
      await db.query(
        "select id from private.outbox where resource_id=any($1::uuid[]) for update",
        [refs],
      );
      await db.query(
        "delete from private.deliveries where user_id=any($1::uuid[]) or notification_id in(select id from public.notifications where event_id in(select id from private.outbox where resource_id=any($2::uuid[])))",
        [roleAuditUsers, refs],
      );
      await db.query(
        "delete from public.notifications where user_id=any($1::uuid[]) or event_id in(select id from private.outbox where resource_id=any($2::uuid[]))",
        [roleAuditUsers, refs],
      );
      await db.query(
        "delete from private.outbox where resource_id=any($1::uuid[])",
        [refs],
      );
      await db.query(
        "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
        [roleAuditUsers, refs],
      );
      await db.query(
        "delete from public.organisation_invites where organisation_id=any($1::uuid[])",
        [roleAuditOrgs],
      );
      await db.query(
        "delete from public.memberships where organisation_id=any($1::uuid[])",
        [roleAuditOrgs],
      );
      await db.query(
        "delete from public.organisations where id=any($1::uuid[])",
        [roleAuditOrgs],
      );
      await db.query("delete from public.profiles where id=any($1::uuid[])", [
        roleAuditUsers,
      ]);
    });
    for (const id of roleAuditUsers) await authAdmin.auth.admin.deleteUser(id);
  }
  if (temporaryAdminId) {
    await transaction(async (db) => {
      await db.query(
        "select id from private.outbox where $1=any(recipient_ids) for update",
        [temporaryAdminId],
      );
      await db.query("delete from private.deliveries where user_id=$1", [
        temporaryAdminId,
      ]);
      await db.query("delete from public.notifications where user_id=$1", [
        temporaryAdminId,
      ]);
      await db.query("delete from private.outbox where resource_id=$1", [
        temporaryAdminId,
      ]);
      const statusEvents = await rows(
        db,
        "select o.id from private.outbox o join private.account_status_changes c on c.id=o.resource_id where c.actor_id=$1 for update of o",
        [temporaryAdminId],
      );
      const statusIds = statusEvents.map((e) => e.id);
      await db.query(
        "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
        [statusIds],
      );
      await db.query(
        "delete from public.notifications where event_id=any($1::uuid[])",
        [statusIds],
      );
      await db.query("delete from private.outbox where id=any($1::uuid[])", [
        statusIds,
      ]);
      await db.query(
        "delete from private.account_status_changes where actor_id=$1",
        [temporaryAdminId],
      );
      await db.query("delete from public.profiles where id=$1", [
        temporaryAdminId,
      ]);
    });
    await authAdmin.auth.admin.deleteUser(temporaryAdminId);
  }
  await pool.end();
}, 30000);
describe("Local API, database and notification contracts", () => {
  it("serves health without pretending live payments are enabled", async () => {
    const r = await call("/health");
    expect(r.data.payments).toBe("simulated");
  });
  it("lists only open future opportunities while retaining the owner's complete request lifecycle", async () => {
    const j = await createJob(400);
    const path = `/v1/jobs?q=${encodeURIComponent(j.title)}`;
    expect((await call(path)).data.some((x: any) => x.id === j.id)).toBe(true);
    for (const status of [
      "draft",
      "awaiting_payment",
      "reserved",
      "filled",
      "closed",
      "expired",
    ]) {
      await pool.query("update public.jobs set status=$2 where id=$1", [
        j.id,
        status,
      ]);
      for (const who of ["", "club"])
        expect(
          (await call(path, who)).data.some((x: any) => x.id === j.id),
        ).toBe(false);
      expect(
        (await call(path + "&mine=1", "club")).data.some(
          (x: any) => x.id === j.id,
        ),
      ).toBe(true);
    }
    await pool.query(
      "update public.jobs set status='open',arrival_at=now()-interval '3 hours',starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' where id=$1",
      [j.id],
    );
    expect((await call(path)).data.some((x: any) => x.id === j.id)).toBe(false);
    const role = await createJob(450, "seasonal");
    await pool.query(
      "update public.jobs set status='open',application_deadline=now()-interval '1 hour' where id=$1",
      [role.id],
    );
    expect(
      (await call(`/v1/jobs?q=${encodeURIComponent(role.title)}`)).data.some(
        (x: any) => x.id === role.id,
      ),
    ).toBe(false);
    expect((await call("/v1/jobs?mine=1")).status).toBe(401);
  });
  it("filters owned requests before the result limit so other users cannot hide them", async () => {
    const own = await createJob(500);
    const others = await rows(
      pool,
      `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status)
      select $1,$1,'Synthetic listing limit filler '||g,'Rugby','Dublin','Synthetic ground',now()+interval '10 days',now()+interval '10 days 2 hours',now()+interval '10 days'-interval '30 minutes','open' from generate_series(1,101) g returning id`,
      [ids.b],
    );
    made.push(...others.map((j) => j.id));
    const mine = await call("/v1/jobs?mine=1", "club");
    expect(mine.status).toBe(200);
    expect(mine.data.some((j: any) => j.id === own.id)).toBe(true);
    expect(mine.data.every((j: any) => j.is_owner)).toBe(true);
  });
  it("requires authentication and rejects malicious browser origins", async () => {
    expect((await call("/v1/bookings")).status).toBe(401);
    const r = await fetch("http://127.0.0.1:4100/api/v1/jobs", {
      headers: { Origin: "https://attacker.test" },
    });
    expect(r.status).toBe(403);
  });
  it("creates fixture and event in one transaction, hides contact details publicly", async () => {
    first = await createJob();
    const j = (await call(`/v1/jobs/${first.id}`)).data;
    expect(j.contact_name).toBeUndefined();
    expect(j.contact_phone).toBeUndefined();
    expect(j.owner_id).toBeUndefined();
    expect(
      await one(
        pool,
        "select 1 from private.outbox where resource_id=$1 and event_type='job.published'",
        [first.id],
      ),
    ).toBeTruthy();
  });
  it("rejects unverified and self quotes", async () => {
    expect(
      (
        await call(`/v1/jobs/${first.id}/quotes`, "new", "POST", {
          amount: 15000,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`/v1/jobs/${first.id}/quotes`, "club", "POST", {
          amount: 15000,
        })
      ).status,
    ).toBe(400);
  });
  it("accepts independent fees, blocks non-owner comparison and hides identities", async () => {
    qa = (
      await call(`/v1/jobs/${first.id}/quotes`, "a", "POST", { amount: 17500 })
    ).data;
    qb = (
      await call(`/v1/jobs/${first.id}/quotes`, "b", "POST", { amount: 19500 })
    ).data;
    expect((await call(`/v1/jobs/${first.id}/quotes`, "a")).status).toBe(403);
    const list = (await call(`/v1/jobs/${first.id}/quotes`, "club")).data;
    expect(list).toHaveLength(2);
    expect(JSON.stringify(list)).not.toMatch(
      /Sarah|Conor|example.test|practitioner_id/,
    );
  });
  it("moderates prepayment free text and immediately releases structured messages", async () => {
    threadId = (
      await call(`/v1/jobs/${first.id}/conversation`, "a", "POST", {})
    ).data.id;
    const m = await call(
      `/v1/conversations/${threadId}/messages`,
      "a",
      "POST",
      {
        body: "My name is Sarah. Call my personal number.",
        client_message_id: randomUUID(),
      },
    );
    expect(m.data.status).toBe("pending");
    expect(
      (await call(`/v1/conversations/${threadId}/messages`, "club")).data
        .messages,
    ).toHaveLength(0);
    const sid = randomUUID();
    const [a, b] = await Promise.all([
      call(`/v1/conversations/${threadId}/messages`, "a", "POST", {
        body: "Is equipment available at the venue?",
        client_message_id: sid,
      }),
      call(`/v1/conversations/${threadId}/messages`, "a", "POST", {
        body: "Is equipment available at the venue?",
        client_message_id: sid,
      }),
    ]);
    expect([a.status, b.status].every((s) => [201, 409].includes(s))).toBe(
      true,
    );
    const received = (
      await call(`/v1/conversations/${threadId}/messages`, "club")
    ).data.messages;
    expect(received).toHaveLength(1);
    structuredMessageId = received[0].id;
    expect(received[0].author).toBe("Practitioner");
    expect(
      (await call(`/v1/conversations/${threadId}/messages`, "b")).status,
    ).toBe(404);
  });
  it("prevents non-admin moderation", async () => {
    const m = await one(
      pool,
      "select id from public.messages where conversation_id=$1 and status='pending'",
      [threadId],
    );
    expect(
      (
        await call(`/v1/admin/messages/${m.id}`, "club", "POST", {
          approve: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`/v1/admin/messages/${m.id}`, "admin", "POST", {
          approve: false,
        })
      ).status,
    ).toBe(200);
  });
  it("rejects stale quote versions", async () => {
    expect(
      (
        await call(`/v1/quotes/${qa.id}/select`, "club", "POST", {
          version: 999,
        })
      ).status,
    ).toBe(409);
  });
  it("serializes competing quote selections and preserves anonymous booking", async () => {
    const rs = await Promise.all([
      call(`/v1/quotes/${qa.id}/select`, "club", "POST", {
        version: qa.version,
      }),
      call(`/v1/quotes/${qb.id}/select`, "club", "POST", {
        version: qb.version,
      }),
    ]);
    expect(rs.filter((x) => x.status === 200)).toHaveLength(1);
    expect(rs.filter((x) => x.status === 409)).toHaveLength(1);
    bookingId = rs.find((x) => x.status === 200)!.data.id;
    const b = (await call(`/v1/bookings/${bookingId}`, "club")).data;
    expect(b.practitioner_id).toBeUndefined();
    expect(b.practitioner.name).toBe("Identity available after payment");
    expect(b.contact_phone).toBeUndefined();
  });
  it("requires payer and explicit simulator flag", async () => {
    expect(
      (await call(`/v1/bookings/${bookingId}/pay`, "club", "POST", {})).status,
    ).toBe(400);
    expect(
      (
        await call(`/v1/bookings/${bookingId}/pay`, "a", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(403);
  });
  it("confirms once with duplicate payment calls and reveals only chosen identity", async () => {
    const rs = await Promise.all([
      call(`/v1/bookings/${bookingId}/pay`, "club", "POST", { simulate: true }),
      call(`/v1/bookings/${bookingId}/pay`, "club", "POST", { simulate: true }),
    ]);
    expect(rs.every((x) => x.status === 200)).toBe(true);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where booking_id=$1 and kind='fixture'",
          [bookingId],
        )
      ).n,
    ).toBe(1);
    const b = (await call(`/v1/bookings/${bookingId}`, "club")).data;
    expect(b.status).toBe("confirmed");
    expect(["Sarah O’Brien", "Conor Walsh"]).toContain(b.practitioner.name);
    const raw = await one(
      pool,
      "select practitioner_id from public.bookings where id=$1",
      [bookingId],
    );
    const loser = raw.practitioner_id === ids.a ? "b" : "a";
    expect((await call(`/v1/bookings/${bookingId}`, loser)).status).toBe(403);
  });
  it("rejects provider double booking at database level", async () => {
    const raw = await one(pool, "select * from public.bookings where id=$1", [
      bookingId,
    ]);
    const j = await createJob(80);
    await pool.query(
      "update public.jobs set starts_at=$2,arrival_at=$2,ends_at=$3 where id=$1",
      [j.id, raw.starts_at, raw.ends_at],
    );
    const role = raw.practitioner_id === ids.a ? "a" : "b";
    const q = (
      await call(`/v1/jobs/${j.id}/quotes`, role, "POST", { amount: 16000 })
    ).data;
    expect(
      (
        await call(`/v1/quotes/${q.id}/select`, "club", "POST", {
          version: q.version,
        })
      ).status,
    ).toBe(409);
  });
  it("blocks early completion and pauses payout when a dispute is opened", async () => {
    expect(
      (await call(`/v1/bookings/${bookingId}/complete`, "club", "POST", {}))
        .status,
    ).toBe(409);
    expect(
      (
        await call(`/v1/bookings/${bookingId}/cases`, "club", "POST", {
          category: "dispute",
          description: "Synthetic test dispute for booking review.",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await one(
          pool,
          "select payout_status from public.bookings where id=$1",
          [bookingId],
        )
      ).payout_status,
    ).toBe("paused");
  });
  it("resolves test cancellation with a single refund ledger record", async () => {
    const c = await one(
      pool,
      "select id from public.cases where booking_id=$1",
      [bookingId],
    );
    expect(
      (
        await call(`/v1/admin/cases/${c.id}`, "admin", "POST", {
          action: "cancel_refund",
          resolution:
            "Synthetic cancellation approved with a full test refund.",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await one(pool, "select status from public.bookings where id=$1", [
          bookingId,
        ])
      ).status,
    ).toBe("cancelled");
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where booking_id=$1 and kind='refund'",
          [bookingId],
        )
      ).n,
    ).toBe(1);
  });
  it("publishes seasonal advert through separate flow without fictitious failure event", async () => {
    const j = await createJob(100, "seasonal");
    expect(j.status).toBe("awaiting_payment");
    expect(
      await one(
        pool,
        "select 1 from private.outbox where resource_id=$1 and event_type='advert.payment_failed'",
        [j.id],
      ),
    ).toBeUndefined();
    expect(
      (
        await call(`/v1/jobs/${j.id}/advert-payment`, "club", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", { amount: 10000 }))
        .status,
    ).toBe(409);
    expect(
      (
        await call(`/v1/jobs/${j.id}/apply`, "a", "POST", {
          rates: "€55 per hour",
          availability: "Weekends",
          message: "Synthetic application",
          consent: false,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(`/v1/jobs/${j.id}/apply`, "a", "POST", {
          rates: "€55 per hour",
          availability: "Weekends",
          message: "Synthetic application",
          consent: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (await call(`/v1/jobs/${j.id}/applications`, "club")).data[0].profile
        .name,
    ).toBe("Sarah O’Brien");
    expect(
      await one(pool, "select 1 from public.bookings where job_id=$1", [j.id]),
    ).toBeUndefined();
  });
  it("deduplicates event fanout and captures email locally", async () => {
    await processEvents();
    await processEvents();
    const dup = await rows(
      pool,
      "select event_id,user_id,count(*) from public.notifications group by event_id,user_id having count(*)>1",
    );
    expect(dup).toHaveLength(0);
    for (let i = 0; i < 8; i++) await deliverEmails();
    const accepted = await one(
      pool,
      "select count(*)::int n from private.deliveries where channel='email' and status='accepted'",
    );
    expect(accepted.n).toBeGreaterThan(0);
    const response = await fetch("http://127.0.0.1:55424/api/v1/messages");
    expect(response.ok).toBe(true);
    const mailbox = await response.json();
    expect(mailbox.total).toBeGreaterThan(0);
  }, 30000);
  it("keeps read receipts independent of message email intent", async () => {
    const read = await call(
      `/v1/conversations/${threadId}/read`,
      "club",
      "POST",
      { message_ids: [structuredMessageId] },
    );
    expect(read.status).toBe(200);
    expect(read.data.acknowledged).toBe(1);
    const e = await one(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='message.fixture_released' and metadata->>'message_id'=$2",
      [threadId, structuredMessageId],
    );
    expect(e).toBeTruthy();
    const captured = await waitForNotificationCapture(e.id, ids.club);
    expect(captured.delivery.status).toBe("accepted");
    expect(
      await one(
        pool,
        "select 1 from private.message_reads where message_id=$1 and user_id=$2",
        [structuredMessageId, ids.club],
      ),
    ).toBeTruthy();
  }, 30000);
  it("denies direct privileged table access and profile role escalation", async () => {
    const headers = {
      apikey: process.env.SUPABASE_ANON_KEY!,
      Authorization: `Bearer ${tokens.a}`,
      "Content-Type": "application/json",
    };
    const r = await fetch(
      process.env.SUPABASE_URL + "/rest/v1/quotes?select=*",
      { headers },
    );
    expect(r.status).toBeGreaterThanOrEqual(400);
    const p = await fetch(
      process.env.SUPABASE_URL + `/rest/v1/profiles?id=eq.${ids.a}`,
      { method: "PATCH", headers, body: JSON.stringify({ is_admin: true }) },
    );
    expect(p.status).toBeGreaterThanOrEqual(400);
    expect(
      (
        await one(pool, "select is_admin from public.profiles where id=$1", [
          ids.a,
        ])
      ).is_admin,
    ).toBe(false);
  });
  it("isolates profile reads with RLS", async () => {
    const r = await fetch(
      process.env.SUPABASE_URL + "/rest/v1/profiles?select=id",
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${tokens.a}`,
        },
      },
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([{ id: ids.a }]);
  });
  it("honours thread email mute while retaining the inbox notification", async () => {
    const muted = await call(
      `/v1/conversations/${threadId}/preferences`,
      "club",
      "PATCH",
      { email_muted: true },
    );
    expect(muted.status).toBe(200);
    try {
      const message = await call(
        `/v1/conversations/${threadId}/messages`,
        "a",
        "POST",
        {
          body: "Could you confirm the expected finish time?",
          client_message_id: randomUUID(),
        },
      );
      expect(message.status).toBe(201);
      expect(message.data.status).toBe("released");
      await expect
        .poll(
          async () => {
            await processEvents();
            await deliverEmails();
            return (
              await one(
                pool,
                "select d.status from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=$1 and e.event_type='message.fixture_released' and e.metadata->>'message_id'=$3 and d.user_id=$2 and d.channel='email'",
                [threadId, ids.club, message.data.id],
              )
            )?.status;
          },
          { timeout: 15000, interval: 100 },
        )
        .toBe("suppressed");
    } finally {
      await call(`/v1/conversations/${threadId}/preferences`, "club", "PATCH", {
        email_muted: false,
      });
    }
  }, 30000);
  it("suppresses email after a destination is blocked", async () => {
    await pool.query(
      "insert into private.email_suppressions(email,reason) values('club@example.test','Synthetic bounce') on conflict do nothing",
    );
    try {
      await transaction((db) =>
        emit(db, "preferences.changed", "profile", ids.club, ids.club, [
          ids.club,
        ]),
      );
      await processEvents();
      await deliverEmails();
      const d = await one(
        pool,
        "select d.status from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.event_type='preferences.changed' and d.user_id=$1 and d.channel='email' order by e.created_at desc limit 1",
        [ids.club],
      );
      expect(d.status).toBe("suppressed");
    } finally {
      await pool.query(
        "delete from private.email_suppressions where email='club@example.test'",
      );
    }
  });
  it("blocks unavailable time, and restores quoting after removal", async () => {
    const j = await createJob(120);
    const result = await call("/v1/availability", "a", "POST", {
      starts_at: j.arrival_at,
      ends_at: j.ends_at,
      label: "QA unavailable",
    });
    expect(result.status).toBe(201);
    const block = await one(
      pool,
      "select id from public.availability_blocks where user_id=$1 and label='QA unavailable'",
      [ids.a],
    );
    try {
      expect(
        (await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", { amount: 16000 }))
          .status,
      ).toBe(403);
    } finally {
      await call(`/v1/availability/${block.id}/remove`, "a", "POST", {});
    }
    expect(
      (await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", { amount: 16000 }))
        .status,
    ).toBe(201);
  });
  it("invalidates pending quotes on material edits", async () => {
    const j = await createJob(125);
    const q = (
      await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", { amount: 16000 })
    ).data;
    expect(
      (
        await call(`/v1/jobs/${j.id}`, "a", "PATCH", {
          venue: "Another ground",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`/v1/jobs/${j.id}`, "club", "PATCH", {
          venue: "Updated synthetic venue",
        })
      ).status,
    ).toBe(200);
    expect(
      (await one(pool, "select status from public.quotes where id=$1", [q.id]))
        .status,
    ).toBe("stale");
    expect(
      (
        await call(`/v1/quotes/${q.id}/select`, "club", "POST", {
          version: q.version,
        })
      ).status,
    ).toBe(409);
  });
  it("expires reservations and releases the slot exactly once", async () => {
    const j = await createJob(130),
      q = (
        await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", { amount: 16000 })
      ).data;
    const b = (
      await call(`/v1/quotes/${q.id}/select`, "club", "POST", {
        version: q.version,
      })
    ).data;
    await pool.query(
      "update public.bookings set reserved_until=now()-interval '1 minute' where id=$1",
      [b.id],
    );
    await schedule();
    await schedule();
    expect(
      (
        await one(pool, "select status from public.bookings where id=$1", [
          b.id,
        ])
      ).status,
    ).toBe("cancelled");
    expect(
      (await one(pool, "select status from public.jobs where id=$1", [j.id]))
        .status,
    ).toBe("open");
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='quote.selection_expired'",
          [b.id],
        )
      ).n,
    ).toBe(1);
  });
  it("requires invite acceptance before granting team access", async () => {
    const org = await one(
      pool,
      "select organisation_id from public.memberships where user_id=$1 and role='owner'",
      [ids.club],
    );
    const job = await one(
      pool,
      "insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status) values($1,$1,$2,'Synthetic invitation cleanup fixture','Rugby','Dublin','Synthetic ground',now()+interval '90 days',now()+interval '90 days'-interval '30 minutes',now()+interval '90 days 2 hours','open') returning id",
      [ids.club, org.organisation_id],
    );
    made.push(job.id);
    const conversation = await one(
      pool,
      "insert into public.conversations(job_id,kind) values($1,'fixture') returning id",
      [job.id],
    );
    const existingReceipts = (
      await rows(
        pool,
        "select id from private.conversation_access_changes where organisation_id=$1 and user_id=$2 order by id",
        [org.organisation_id, ids.new],
      )
    ).map((r) => r.id);
    try {
      expect(
        (await call(`/v1/conversations/${conversation.id}/messages`, "new"))
          .status,
      ).toBe(404);
      expect(
        (
          await call(
            `/v1/organisations/${org.organisation_id}/invite`,
            "a",
            "POST",
            { email: "new@example.test", role: "manager" },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await call(
            `/v1/organisations/${org.organisation_id}/invite`,
            "club",
            "POST",
            { email: "new@example.test", role: "manager" },
          )
        ).status,
      ).toBe(200);
      expect(
        await one(pool, "select 1 from public.memberships where user_id=$1", [
          ids.new,
        ]),
      ).toBeUndefined();
      const i = await one(
        pool,
        "select id from public.organisation_invites where invitee_id=$1 and status='pending'",
        [ids.new],
      );
      expect(
        (
          await call(`/v1/invitations/${i.id}/respond`, "a", "POST", {
            accept: true,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await call(`/v1/invitations/${i.id}/respond`, "new", "POST", {
            accept: true,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await one(
            pool,
            "select role from public.memberships where user_id=$1",
            [ids.new],
          )
        ).role,
      ).toBe("manager");
      expect(
        (await call(`/v1/conversations/${conversation.id}/messages`, "new"))
          .status,
      ).toBe(200);
      expect(
        await rows(
          pool,
          "select id from private.conversation_access_changes where organisation_id=$1 and user_id=$2 and not(id=any($3::uuid[]))",
          [org.organisation_id, ids.new, existingReceipts],
        ),
      ).toHaveLength(1);
    } finally {
      const addedReceipts = (
        await rows(
          pool,
          "select id from private.conversation_access_changes where organisation_id=$1 and user_id=$2 and not(id=any($3::uuid[]))",
          [org.organisation_id, ids.new, existingReceipts],
        )
      ).map((r) => r.id);
      await cleanupAccessReceiptFixtures(addedReceipts);
      await pool.query("delete from public.memberships where user_id=$1", [
        ids.new,
      ]);
      await pool.query(
        "delete from public.organisation_invites where invitee_id=$1",
        [ids.new],
      );
      expect(
        (
          await rows(
            pool,
            "select id from private.conversation_access_changes where organisation_id=$1 and user_id=$2 order by id",
            [org.organisation_id, ids.new],
          )
        ).map((r) => r.id),
      ).toEqual(existingReceipts);
    }
  });
  it("isolates a poison event, holds it after bounded retries and safely replays after repair", async () => {
    const bad = await one(
      pool,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids) values('qa.unknown_event','job',$1,$2) returning id",
      [first.id, [ids.club]],
    );
    const good = await one(
      pool,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids) values('job.published','job',$1,$2) returning id",
      [first.id, [ids.club]],
    );
    try {
      await processEvents();
      // A bounded cycle can skip a target owned by the background worker.
      // Wait for its committed state rather than assuming cycle ownership.
      await expect
        .poll(
          async () => {
            await processEvents();
            return (
              await one(
                pool,
                "select attempts from private.outbox where id=$1",
                [bad.id],
              )
            ).attempts;
          },
          { timeout: 5000, interval: 30 },
        )
        .toBe(1);
      const failed = await one(
        pool,
        "select * from private.outbox where id=$1",
        [bad.id],
      );
      expect(failed.attempts).toBe(1);
      expect(failed.error).toBe("UNKNOWN_EVENT");
      expect(new Date(failed.next_attempt_at).getTime()).toBeGreaterThan(
        Date.now(),
      );
      expect(failed.processed_at).toBeNull();
      await expect
        .poll(
          async () => {
            await processEvents();
            return (
              await one(
                pool,
                "select processed_at from private.outbox where id=$1",
                [good.id],
              )
            ).processed_at;
          },
          { timeout: 5000, interval: 30 },
        )
        .toBeTruthy();
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from public.notifications where event_id=$1",
            [bad.id],
          )
        ).n,
      ).toBe(0);
      await processEvents();
      expect(
        (
          await one(pool, "select attempts from private.outbox where id=$1", [
            bad.id,
          ])
        ).attempts,
      ).toBe(1);
      await pool.query(
        "update private.outbox set attempts=5,fanout_failures=5,next_attempt_at=now() where id=$1",
        [bad.id],
      );
      await processEvents();
      await expect
        .poll(
          async () => {
            await processEvents();
            return (
              await one(
                pool,
                "select dead_lettered_at from private.outbox where id=$1",
                [bad.id],
              )
            ).dead_lettered_at;
          },
          { timeout: 5000, interval: 30 },
        )
        .toBeTruthy();
      const incident = await rows(
        pool,
        "select recipient_ids from private.outbox where event_type='ops.delivery_dead_letter' and resource_id=$1",
        [bad.id],
      );
      expect(incident).toHaveLength(1);
      expect(incident[0].recipient_ids).toContain(ids.admin);
      expect(
        (
          await call(`/v1/admin/outbox/${bad.id}/retry`, "club", "POST", {
            reason: "Synthetic cause resolved",
          })
        ).status,
      ).toBe(403);
      await pool.query(
        "update private.outbox set event_type='job.published' where id=$1",
        [bad.id],
      );
      expect(
        (
          await call(`/v1/admin/outbox/${bad.id}/retry`, "admin", "POST", {
            reason: "Synthetic cause resolved",
          })
        ).status,
      ).toBe(200);
      await processEvents();
      await expect
        .poll(
          async () => {
            await processEvents();
            return (
              await one(
                pool,
                "select processed_at from private.outbox where id=$1",
                [bad.id],
              )
            ).processed_at;
          },
          { timeout: 5000, interval: 30 },
        )
        .toBeTruthy();
      const replayed = await one(
        pool,
        "select * from private.outbox where id=$1",
        [bad.id],
      );
      expect(replayed.processed_at).toBeTruthy();
      expect(replayed.replay_count).toBe(1);
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from public.notifications where event_id=$1",
            [bad.id],
          )
        ).n,
      ).toBe(1);
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and channel='email'",
            [bad.id],
          )
        ).n,
      ).toBe(1);
      expect(
        (
          await call(`/v1/admin/outbox/${bad.id}/retry`, "admin", "POST", {
            reason: "Synthetic repeated replay",
          })
        ).status,
      ).toBe(409);
    } finally {
      await transaction(async (db) => {
        await db.query(
          "select id from private.outbox where resource_id=$1 for update",
          [bad.id],
        );
        await db.query(
          "delete from private.deliveries where notification_id in(select id from public.notifications where event_id in(select id from private.outbox where resource_id=$1))",
          [bad.id],
        );
        await db.query(
          "delete from public.notifications where event_id in(select id from private.outbox where resource_id=$1)",
          [bad.id],
        );
        await db.query("delete from private.outbox where resource_id=$1", [
          bad.id,
        ]);
      });
    }
  }, 25000);

  it("rolls back business writes when an event cannot be recorded", async () => {
    const id = randomUUID();
    await expect(
      transaction(async (db) => {
        await db.query(
          "insert into private.schedule_receipts(key) values($1)",
          [id],
        );
        await emit(db, "unknown.event", "job", first.id, ids.club, [ids.club]);
      }),
    ).rejects.toThrow("Uncatalogued");
    expect(
      await one(pool, "select 1 from private.schedule_receipts where key=$1", [
        id,
      ]),
    ).toBeUndefined();
  });
});
describe("Session and administrative security", () => {
  beforeAll(() => waitForSharedIPBudget(), 65000);
  it("completes emailed recovery once, changes the password and revokes old sessions", async () => {
    const email = `recovery-${randomUUID()}@example.test`;
    const password = "RecoveryLocal!2026";
    const created = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(created.error).toBeNull();
    const id = created.data.user!.id;
    await pool.query(
      "insert into public.profiles(id,email,full_name,profession) values($1,$2,'Synthetic recovery account','Club organiser')",
      [id, email],
    );
    try {
      const before = await call("/auth/login", "", "POST", {
        email,
        password,
        native: true,
      });
      expect(before.status).toBe(200);
      tokens.recoveryOld = before.data.session.access_token;
      expect(
        (
          await call("/auth/recover", "", "POST", {
            ...before.data.session,
            password: "DifferentLocal!2026",
          })
        ).status,
      ).toBe(401);
      expect(
        (await call("/auth/password-reset", "", "POST", { email })).status,
      ).toBe(200);
      let message: any;
      for (let n = 0; n < 30 && !message; n++) {
        const inbox = (await (
          await fetch("http://127.0.0.1:55424/api/v1/messages")
        ).json()) as any;
        message = inbox.messages.find((m: any) =>
          m.To?.some((to: any) => to.Address === email),
        );
        if (!message) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(!!message).toBe(true);
      const mail = (await (
        await fetch(`http://127.0.0.1:55424/api/v1/message/${message.ID}`)
      ).json()) as any;
      const link = (mail.HTML as string)
        .match(/href="([^"]*\/auth\/v1\/verify[^\"]*)"/)?.[1]
        ?.replaceAll("&amp;", "&");
      expect(!!link).toBe(true);
      const target = new URL(link!);
      expect(target.origin).toBe("http://127.0.0.1:55421");
      const redirect = await fetch(target, { redirect: "manual" });
      const destination = new URL(redirect.headers.get("location")!);
      expect(destination.origin).toBe("http://localhost:3008");
      expect(destination.pathname).toBe("/reset-password");
      const fields = new URLSearchParams(destination.hash.slice(1));
      expect(fields.get("type")).toBe("recovery");
      const body = {
        access_token: fields.get("access_token"),
        refresh_token: fields.get("refresh_token"),
        password: "DifferentLocal!2026",
      };
      const recoveryResult = await call("/auth/recover", "", "POST", body);
      expect(recoveryResult.status).toBe(200);
      expect((await call("/auth/recover", "", "POST", body)).status).toBe(401);
      expect((await call("/v1/me", "recoveryOld")).status).toBe(401);
      expect(
        (
          await call("/auth/login", "", "POST", {
            email,
            password,
            native: true,
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await call("/auth/login", "", "POST", {
            email,
            password: body.password,
            native: true,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from private.outbox where resource_id=$1 and event_type='auth.password_changed'",
            [id],
          )
        ).n,
      ).toBe(1);
    } finally {
      await transaction(async (db) => {
        await db.query(
          "select id from private.outbox where resource_id=$1 for update",
          [id],
        );
        // Email send preparation locks profile before delivery. Fixture deletion
        // must use the same order before removing the profile at the end.
        await db.query(
          "select id from public.profiles where id=$1 for update",
          [id],
        );
        await db.query("delete from private.deliveries where user_id=$1", [id]);
        await db.query("delete from public.notifications where user_id=$1", [
          id,
        ]);
        await db.query("delete from private.outbox where resource_id=$1", [id]);
        await db.query("delete from public.profiles where id=$1", [id]);
      });
      await pool.query("delete from private.auth_email_jobs where user_id=$1", [
        id,
      ]);
      await authAdmin.auth.admin.deleteUser(id);
    }
  }, 20000);

  it("resets from a captured mobile recovery code without exposing sessions and rejects replay", async () => {
    const email = `mobile-recovery-${randomUUID()}@example.test`;
    const password = "RecoveryMobile!2026";
    const created = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(created.error).toBeNull();
    const id = created.data.user!.id;
    await pool.query(
      "insert into public.profiles(id,email,full_name,profession) values($1,$2,'Synthetic mobile recovery','Club organiser')",
      [id, email],
    );
    try {
      const old = await createAuthClient().auth.signInWithPassword({
        email,
        password,
      });
      expect(old.error).toBeNull();
      tokens.mobileRecoveryOld = old.data.session!.access_token;
      expect(
        (await call("/auth/password-reset", "", "POST", { email })).status,
      ).toBe(200);
      let message: any;
      for (let n = 0; n < 30 && !message; n++) {
        const inbox = (await (
          await fetch("http://127.0.0.1:55424/api/v1/messages")
        ).json()) as any;
        message = inbox.messages.find((m: any) =>
          m.To?.some((to: any) => to.Address === email),
        );
        if (!message) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(message).toBeTruthy();
      const mail = (await (
        await fetch(`http://127.0.0.1:55424/api/v1/message/${message.ID}`)
      ).json()) as any;
      const code = mail.HTML.match(/data-recovery-code[^>]*>\s*(\d{6})/)?.[1];
      expect(code).toMatch(/^\d{6}$/);
      const body = { email, code, password: "RecoveredMobile!2026" };
      const wrong = code === "000000" ? "111111" : "000000";
      expect(
        (await call("/auth/recover-code", "", "POST", { ...body, code: wrong }))
          .status,
      ).toBe(401);
      expect(
        (
          await call("/auth/recover-code", "", "POST", {
            ...body,
            email: "unknown-mobile@example.test",
          })
        ).status,
      ).toBe(401);
      // Password validation must happen before single-use proof is consumed.
      expect(
        (
          await call("/auth/recover-code", "", "POST", {
            ...body,
            password: "short",
          })
        ).status,
      ).toBe(400);
      const completed = await call("/auth/recover-code", "", "POST", body);
      expect(completed).toEqual({ status: 200, data: { ok: true } });
      expect((await call("/auth/recover-code", "", "POST", body)).status).toBe(
        401,
      );
      expect((await call("/v1/me", "mobileRecoveryOld")).status).toBe(401);
      expect(await directRead("profiles", "mobileRecoveryOld")).toEqual([]);
      const refreshed = await createAuthClient().auth.refreshSession({
        refresh_token: old.data.session!.refresh_token,
      });
      expect(refreshed.error).toBeTruthy();
      expect(
        (await createAuthClient().auth.signInWithPassword({ email, password }))
          .error,
      ).toBeTruthy();
      expect(
        (
          await createAuthClient().auth.signInWithPassword({
            email,
            password: body.password,
          })
        ).error,
      ).toBeNull();
      const event = await rows(
        pool,
        "select metadata from private.outbox where resource_id=$1 and event_type='auth.password_changed'",
        [id],
      );
      expect(event).toHaveLength(1);
      expect(JSON.stringify(event)).not.toContain(code);
      expect(JSON.stringify(event)).not.toContain(body.password);
    } finally {
      await transaction(async (db) => {
        await db.query(
          "select id from private.outbox where resource_id=$1 for update",
          [id],
        );
        // Email send preparation locks profile before delivery. Fixture deletion
        // must use the same order before removing the profile at the end.
        await db.query(
          "select id from public.profiles where id=$1 for update",
          [id],
        );
        await db.query("delete from private.deliveries where user_id=$1", [id]);
        await db.query("delete from public.notifications where user_id=$1", [
          id,
        ]);
        await db.query("delete from private.outbox where resource_id=$1", [id]);
        await db.query("delete from public.profiles where id=$1", [id]);
      });
      await pool.query("delete from private.auth_email_jobs where user_id=$1", [
        id,
      ]);
      await authAdmin.auth.admin.deleteUser(id);
    }
  }, 20000);

  it("rejects an access token immediately after local logout without ending other sessions", async () => {
    const login = await call("/auth/login", "", "POST", {
      email: "physio@example.test",
      password: localDemoPassword(),
      native: true,
    });
    expect(login.status).toBe(200);
    tokens.logoutCheck = login.data.session.access_token;
    expect((await call("/v1/me", "logoutCheck")).status).toBe(200);
    expect((await call("/auth/logout", "logoutCheck", "POST", {})).status).toBe(
      200,
    );
    expect((await call("/v1/me", "logoutCheck")).status).toBe(401);
    expect(await directRead("profiles", "logoutCheck")).toEqual([]);
    expect(await directRead("notifications", "logoutCheck")).toEqual([]);
    expect(await directRead("profiles", "a")).toHaveLength(1);
    expect((await call("/v1/me", "a")).status).toBe(200);
    expect(
      (
        await call("/auth/refresh", "", "POST", {
          native: true,
          refresh_token: login.data.session.refresh_token,
        })
      ).status,
    ).toBe(401);
  });
  it("notifies booking parties and admins once when evidence is rejected, and prevents payment", async () => {
    const j = await createJob(160);
    const q = await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", {
      amount: 15000,
    });
    expect(q.status).toBe(201);
    const selected = await call(
      `/v1/quotes/${q.data.id}/select`,
      "club",
      "POST",
      { version: q.data.version },
    );
    expect(selected.status).toBe(200);
    const c = await one(
      pool,
      "select * from public.credentials where user_id=$1 and kind='insurance' and status='approved' limit 1",
      [ids.a],
    );
    try {
      expect(
        (
          await call(`/v1/admin/credentials/${c.id}`, "club", "POST", {
            status: "rejected",
            note: "Synthetic verification test",
          })
        ).status,
      ).toBe(403);
      for (let i = 0; i < 2; i++)
        expect(
          (
            await call(`/v1/admin/credentials/${c.id}`, "admin", "POST", {
              status: "rejected",
              note: "Synthetic verification test",
            })
          ).status,
        ).toBe(200);
      const events = await rows(
        pool,
        "select recipient_ids from private.outbox where resource_id=$1 and event_type='booking.eligibility_at_risk'",
        [selected.data.id],
      );
      expect(events).toHaveLength(1);
      expect(events[0].recipient_ids).toEqual(
        expect.arrayContaining([ids.a, ids.club, ids.admin]),
      );
      expect(
        (
          await call(`/v1/bookings/${selected.data.id}/pay`, "club", "POST", {
            simulate: true,
          })
        ).status,
      ).toBe(409);
    } finally {
      // Restore the derived evidence state as well as the shared demo document.
      await transaction(async (db) => {
        await db.query(
          "update public.credentials set status=$2,review_note=$3,reviewed_by=$4,reviewed_at=$5 where id=$1",
          [c.id, c.status, c.review_note, c.reviewed_by, c.reviewed_at],
        );
        await refreshVerification(db, ids.a);
      });
    }
  });
  it("does not restrict a practitioner when an old credential expires with a valid replacement", async () => {
    const c = await one(
      pool,
      "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,'insurance','QA replaced expired evidence','approved',current_date-1) returning id",
      [ids.b],
    );
    try {
      await schedule();
      expect(
        (
          await one(pool, "select status from public.credentials where id=$1", [
            c.id,
          ])
        ).status,
      ).toBe("expired");
      expect(
        (
          await one(
            pool,
            "select verification_status from public.profiles where id=$1",
            [ids.b],
          )
        ).verification_status,
      ).toBe("verified");
    } finally {
      await pool.query("delete from public.credentials where id=$1", [c.id]);
    }
  });
  it("suspends access immediately and makes duplicate suspension requests idempotent", async () => {
    const draft = await createJob(420);
    await pool.query(
      "update public.jobs set owner_id=$2,payer_id=$2,organisation_id=null,status='draft' where id=$1",
      [draft.id, ids.new],
    );
    expect((await call(`/v1/jobs/${draft.id}`, "new")).status).toBe(200);
    const p = await one(
      pool,
      "select verification_status from public.profiles where id=$1",
      [ids.new],
    );
    const before = await one(
      pool,
      "select count(*)::int n from private.outbox o join private.account_status_changes c on c.id=o.resource_id where c.user_id=$1 and o.event_type='account.suspended'",
      [ids.new],
    );
    try {
      expect(
        (
          await call(`/v1/admin/users/${ids.new}/status`, "club", "POST", {
            suspended: true,
            reason: "Synthetic access review",
          })
        ).status,
      ).toBe(403);
      for (let i = 0; i < 2; i++)
        expect(
          (
            await call(`/v1/admin/users/${ids.new}/status`, "admin", "POST", {
              suspended: true,
              reason: "Synthetic access review",
            })
          ).status,
        ).toBe(200);
      expect((await call("/v1/me", "new")).status).toBe(403);
      expect((await call(`/v1/jobs/${draft.id}`, "new")).status).toBe(404);
      expect(await directRead("profiles", "new")).toEqual([]);
      expect(await directRead("notifications", "new")).toEqual([]);
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from private.outbox o join private.account_status_changes c on c.id=o.resource_id where c.user_id=$1 and o.event_type='account.suspended'",
            [ids.new],
          )
        ).n,
      ).toBe(before.n + 1);
      expect(
        (
          await call(`/v1/admin/users/${ids.admin}/status`, "admin", "POST", {
            suspended: true,
            reason: "Synthetic access review",
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call(`/v1/admin/users/${ids.new}/status`, "admin", "POST", {
            suspended: false,
            reason: "Synthetic restoration review",
          })
        ).status,
      ).toBe(200);
      expect((await call("/v1/me", "new")).data.verification_status).toBe(
        "pending",
      );
    } finally {
      await pool.query(
        "update public.profiles set verification_status=$2 where id=$1",
        [ids.new, p.verification_status],
      );
    }
  });
  it("requires the other party for rescheduling and preserves arrival lead time in eligibility checks", async () => {
    const j = await createJob(190);
    const q = await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", {
      amount: 15000,
    });
    const selected = await call(
      `/v1/quotes/${q.data.id}/select`,
      "club",
      "POST",
      { version: q.data.version },
    );
    expect(selected.status).toBe(200);
    const id = selected.data.id;
    expect(
      (await call(`/v1/bookings/${id}/pay`, "club", "POST", { simulate: true }))
        .status,
    ).toBe(200);
    const start = new Date(Date.now() + 191 * 86400000);
    const end = new Date(+start + 7200000);
    expect(
      (
        await call(`/v1/bookings/${id}/reschedule`, "club", "POST", {
          starts_at: start.toISOString(),
          ends_at: end.toISOString(),
        })
      ).status,
    ).toBe(200);
    const r = await one(
      pool,
      "select * from public.reschedule_requests where booking_id=$1",
      [id],
    );
    expect(
      (
        await call(`/v1/reschedules/${r.id}/respond`, "club", "POST", {
          accept: true,
        })
      ).status,
    ).toBe(403);
    const block = await one(
      pool,
      "insert into public.availability_blocks(user_id,starts_at,ends_at,label) values($1,$2,$3,'QA arrival-only conflict') returning id",
      [ids.a, new Date(+start - 45 * 60000), new Date(+start - 15 * 60000)],
    );
    try {
      expect(
        (
          await call(`/v1/reschedules/${r.id}/respond`, "a", "POST", {
            accept: true,
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await one(
            pool,
            "select status from public.reschedule_requests where id=$1",
            [r.id],
          )
        ).status,
      ).toBe("pending");
    } finally {
      await pool.query("delete from public.availability_blocks where id=$1", [
        block.id,
      ]);
    }
    expect(
      (
        await call(`/v1/reschedules/${r.id}/respond`, "a", "POST", {
          accept: true,
        })
      ).status,
    ).toBe(200);
    const updated = await one(
      pool,
      "select * from public.bookings where id=$1",
      [id],
    );
    expect(new Date(updated.starts_at).getTime()).toBe(+start - 30 * 60000);
    expect(
      new Date(
        (
          await one(pool, "select starts_at from public.jobs where id=$1", [
            j.id,
          ])
        ).starts_at,
      ).getTime(),
    ).toBe(+start);
    expect(
      (
        await call(`/v1/reschedules/${r.id}/respond`, "a", "POST", {
          accept: true,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='reschedule.accepted'",
          [id],
        )
      ).n,
    ).toBe(1);
  });
  it("shows overdue completion in the admin review queue, fans out context and clears it on confirmation or a review case", async () => {
    for (const [offset, action] of [
      [150, "complete"],
      [155, "case"],
    ] as const) {
      const j = await createJob(200 + offset);
      const q = (
        await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", { amount: 16000 })
      ).data;
      const selected = await call(`/v1/quotes/${q.id}/select`, "club", "POST", {
        version: q.version,
      });
      expect(selected.status).toBe(200);
      const id = selected.data.id;
      expect(
        (
          await call(`/v1/bookings/${id}/pay`, "club", "POST", {
            simulate: true,
          })
        ).status,
      ).toBe(200);
      await transaction(async (db) => {
        await db.query(
          "update public.jobs set starts_at=now()-($2*interval '1 day'),arrival_at=now()-($2*interval '1 day')-interval '30 minutes',ends_at=now()-($2*interval '1 day')+interval '2 hours' where id=$1",
          [j.id, offset],
        );
        await db.query(
          "update public.bookings b set starts_at=j.starts_at,ends_at=j.ends_at from public.jobs j where b.id=$1 and j.id=b.job_id",
          [id],
        );
        await scheduleBookingNotifications(db, id);
      });
      await processEvents();
      const queue = await call("/v1/admin/queues/completion_reviews", "admin");
      expect(queue.status).toBe(200);
      expect(queue.data.items.some((b: any) => b.id === id)).toBe(true);
      // Another worker can own the event after processEvents returns. Wait
      // for all committed recipients, not for ownership of one maintenance batch.
      await expect
        .poll(
          async () => {
            await processEvents();
            return (
              await rows(
                pool,
                "select n.user_id from public.notifications n join private.outbox o on o.id=n.event_id where o.event_type='booking.nonresponse_escalated' and o.resource_id=$1",
                [id],
              )
            ).map((n) => n.user_id);
          },
          { timeout: 15000, interval: 100 },
        )
        .toEqual(expect.arrayContaining([ids.club, ids.a, ids.admin]));
      const notes = await rows(
        pool,
        "select n.* from public.notifications n join private.outbox o on o.id=n.event_id where o.event_type='booking.nonresponse_escalated' and o.resource_id=$1",
        [id],
      );
      expect(notes.map((n) => n.user_id)).toEqual(
        expect.arrayContaining([ids.club, ids.a, ids.admin]),
      );
      expect(
        notes.every(
          (n) =>
            n.body.includes("Venue: Synthetic test ground, Dublin") &&
            n.body.includes(
              "does not confirm that cover was provided or release a payout",
            ),
        ),
      ).toBe(true);
      expect(
        notes.every(
          (n) =>
            !n.body.includes("Private contact") &&
            !n.body.includes("Private phone"),
        ),
      ).toBe(true);
      if (action === "complete")
        expect(
          (await call(`/v1/bookings/${id}/complete`, "club", "POST", {}))
            .status,
        ).toBe(200);
      else
        expect(
          (
            await call(`/v1/bookings/${id}/cases`, "admin", "POST", {
              category: "dispute",
              description:
                "Synthetic administrator review after overdue confirmation.",
            })
          ).status,
        ).toBe(200);
      expect(
        (
          await call("/v1/admin/queues/completion_reviews", "admin")
        ).data.items.some((b: any) => b.id === id),
      ).toBe(false);
      const b = await one(
        pool,
        "select status,payout_status from public.bookings where id=$1",
        [id],
      );
      expect(b.status).toBe(action === "complete" ? "completed" : "disputed");
      expect(b.payout_status).toBe(
        action === "complete" ? "pending" : "paused",
      );
      if (action === "case")
        expect(
          (
            await one(
              pool,
              "select count(*)::int n from private.audit where resource_id=$1 and actor_id=$2 and event='booking.case_opened'",
              [id, ids.admin],
            )
          ).n,
        ).toBe(1);
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from public.payments where booking_id=$1 and kind='payout'",
            [id],
          )
        ).n,
      ).toBe(0);
      await pool.query(
        "delete from private.schedule_receipts where key like $1",
        [`%:${id}:%`],
      );
    }
  }, 40000);
  it("releases a local payout only after completion and records duplicate requests once", async () => {
    const j = await createJob(170);
    const q = await call(`/v1/jobs/${j.id}/quotes`, "b", "POST", {
      amount: 15000,
    });
    const b = await call(`/v1/quotes/${q.data.id}/select`, "club", "POST", {
      version: q.data.version,
    });
    expect(b.status).toBe(200);
    expect(
      (
        await call(`/v1/bookings/${b.data.id}/pay`, "club", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(`/v1/admin/bookings/${b.data.id}/payout`, "admin", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(409);
    await pool.query(
      "update public.bookings set starts_at=now()-interval '4 hours',ends_at=now()-interval '2 hours' where id=$1",
      [b.data.id],
    );
    expect(
      (await call(`/v1/bookings/${b.data.id}/complete`, "club", "POST", {}))
        .status,
    ).toBe(200);
    expect(
      (
        await call(`/v1/admin/bookings/${b.data.id}/payout`, "b", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(403);
    const results = await Promise.all(
      [1, 2].map(() =>
        call(`/v1/admin/bookings/${b.data.id}/payout`, "admin", "POST", {
          simulate: true,
        }),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where booking_id=$1 and kind='payout'",
          [b.data.id],
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='payout.paid'",
          [b.data.id],
        )
      ).n,
    ).toBe(1);
  });
});

describe("Ireland time and daylight saving", () => {
  it("preserves date-only fields without developer-machine timezone conversion", async () => {
    expect((await one(pool, "select date '2028-12-31' as day")).day).toBe(
      "2028-12-31",
    );
  });
  it("requires evidence through the Irish calendar day on which a fixture ends", async () => {
    const c = await one(
      pool,
      "select * from public.credentials where user_id=$1 and kind='insurance' and status='approved' limit 1",
      [ids.b],
    );
    const p = await one(pool, "select * from public.profiles where id=$1", [
      ids.b,
    ]);
    try {
      await pool.query(
        "update public.credentials set expires_at='2027-07-15' where id=$1",
        [c.id],
      );
      const job = {
        profession: p.profession,
        arrival_at: "2027-07-15T21:00:00Z",
        ends_at: "2027-07-15T22:30:00Z",
      };
      expect(await eligible(pool, p, job)).toBe(true);
      expect(
        await eligible(pool, p, { ...job, ends_at: "2027-07-15T23:30:00Z" }),
      ).toBe(false);
    } finally {
      await pool.query(
        "update public.credentials set expires_at=$2 where id=$1",
        [c.id, c.expires_at],
      );
    }
  });
  it("preserves winter and summer local clock times", () => {
    expect(irelandToUTC("2027-01-15T14:00")).toBe("2027-01-15T14:00:00.000Z");
    expect(irelandToUTC("2027-07-15T14:00")).toBe("2027-07-15T13:00:00.000Z");
  });
  it("rejects nonexistent spring and ambiguous autumn times", () => {
    expect(() => irelandToUTC("2027-03-28T01:30")).toThrow();
    expect(() => irelandToUTC("2027-10-31T01:30")).toThrow();
  });
});

describe("Native notification navigation", () => {
  it("opens the exact conversation or booking from an inbox update", () => {
    const id = "12345678-1234-1234-1234-123456789abc";
    expect(mobileNotificationRoute(`/messages?thread=${id}`)).toBe(
      `/messages/${id}`,
    );
    expect(mobileNotificationRoute(`/bookings/${id}`)).toBe(`/bookings/${id}`);
  });
  it("rejects external URLs and malformed notification destinations", () => {
    expect(mobileNotificationRoute("https://attacker.test/bookings/123")).toBe(
      "/profile",
    );
    expect(mobileNotificationRoute("/messages?thread=../../admin")).toBe(
      "/profile",
    );
  });
});

const stripeFixture = new Stripe("sk_test_offline_signature_fixture_only");
let paymentFixtureNumber = 0;
function fixtureProvider() {
  const created: any[] = [];
  const objects = new Map<string, any>();
  const provider: PaymentProvider = {
    async createIntent(a) {
      created.push({ ...a });
      const id = `pi_local_${a.id.replaceAll("-", "")}`;
      const intent = {
        id,
        amount: a.amount,
        currency: a.currency,
        livemode: false,
        status: "requires_payment_method",
        client_secret: `${id}_secret_synthetic`,
      };
      objects.set(id, intent);
      return intent;
    },
    async retrieveIntent(id) {
      return objects.get(id);
    },
  };
  return { provider, created };
}
async function paymentFixture() {
  const j = await createJob(240 + paymentFixtureNumber++);
  const q = await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", {
    amount: 15000,
  });
  expect(q.status).toBe(201);
  const selected = await call(
    `/v1/quotes/${q.data.id}/select`,
    "club",
    "POST",
    { version: q.data.version },
  );
  expect(selected.status).toBe(200);
  const fake = fixtureProvider();
  const actor = await one(pool, "select * from public.profiles where id=$1", [
    ids.club,
  ]);
  const prepared = await preparePayment(actor, selected.data.id, fake.provider);
  const attempt = await one(
    pool,
    "select * from private.payment_attempts where id=$1",
    [prepared.attempt_id],
  );
  return { j, bookingId: selected.data.id, attempt, prepared, actor, ...fake };
}
function providerEnvelope(type: string, object: any, patch: any = {}) {
  const id = `evt_local_${randomUUID().replaceAll("-", "")}`;
  providerEventIds.push(id);
  return {
    id,
    object: "event",
    type,
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    data: { object },
    ...patch,
  };
}
function paymentObject(f: any, status = "succeeded", patch: any = {}) {
  return {
    id: f.attempt.provider_object_id,
    object: "payment_intent",
    amount: f.attempt.amount,
    amount_received: status === "succeeded" ? f.attempt.amount : 0,
    currency: "eur",
    status,
    ...patch,
  };
}
async function sendProviderEvent(
  e: any,
  options: { signature?: string; timestamp?: number } = {},
) {
  const payload = JSON.stringify(e);
  const signature =
    options.signature ||
    stripeFixture.webhooks.generateTestHeaderString({
      payload,
      secret: process.env.STRIPE_WEBHOOK_SECRET!,
      ...(options.timestamp ? { timestamp: options.timestamp } : {}),
    });
  const r = await fetch("http://127.0.0.1:4100/api/webhooks/stripe", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Signature": signature,
    },
    body: payload,
  });
  return { status: r.status, data: await r.json() };
}
describe("Signed payment provider integration with offline fixtures", () => {
  it("sends the pinned SDK request with server money and a durable idempotency key", async () => {
    const oldMode = process.env.PAYMENT_PROVIDER,
      oldKey = process.env.STRIPE_SECRET_KEY,
      oldAccount = process.env.STRIPE_ACCOUNT_ID;
    const calls: Array<{
      url: string;
      body: URLSearchParams;
      headers: Headers;
    }> = [];
    process.env.PAYMENT_PROVIDER = "stripe_test";
    process.env.STRIPE_SECRET_KEY = "sk_test_synthetic_transport_only";
    process.env.STRIPE_ACCOUNT_ID = "acct_sdk_offline";
    try {
      const client = Stripe.createFetchHttpClient(async (url, init) => {
        calls.push({
          url: String(url),
          body: new URLSearchParams(String(init?.body)),
          headers: new Headers(init?.headers),
        });
        return new Response(
          JSON.stringify({
            id: "pi_sdk_fixture",
            object: "payment_intent",
            amount: 16500,
            currency: "eur",
            livemode: false,
            status: "requires_payment_method",
            client_secret: "pi_sdk_fixture_secret_local",
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "request-id": "req_offline_fixture",
            },
          },
        );
      });
      const adapter = new StripeTestProvider(client);
      const a = {
        id: randomUUID(),
        booking_id: randomUUID(),
        amount: 16500,
        currency: "eur",
      };
      await adapter.createIntent(a);
      await adapter.createIntent(a);
      expect(calls).toHaveLength(2);
      expect(calls[0].url).toBe("https://api.stripe.com/v1/payment_intents");
      expect(calls[0].body.get("amount")).toBe("16500");
      expect(calls[0].body.get("allowed_payment_method_types[0]")).toBe("card");
      expect(calls[0].body.get("metadata[attempt_id]")).toBe(a.id);
      expect(calls[0].headers.get("Stripe-Version")).toBe("2026-11-18.endive");
      expect(calls[0].headers.get("Idempotency-Key")).toBe(
        `pitchside:intent:${a.id}`,
      );
      expect(calls[1].headers.get("Idempotency-Key")).toBe(
        calls[0].headers.get("Idempotency-Key"),
      );
    } finally {
      if (oldAccount === undefined) delete process.env.STRIPE_ACCOUNT_ID;
      else process.env.STRIPE_ACCOUNT_ID = oldAccount;
      if (oldMode === undefined) delete process.env.PAYMENT_PROVIDER;
      else process.env.PAYMENT_PROVIDER = oldMode;
      if (oldKey === undefined) delete process.env.STRIPE_SECRET_KEY;
      else process.env.STRIPE_SECRET_KEY = oldKey;
    }
  });

  it("pins checkout to a verified provider account and rejects later account switching", async () => {
    const f = await paymentFixture();
    let verified = 0,
      retrieved = 0;
    const provider: PaymentProvider = {
      ...f.provider,
      accountId: "acct_checkout_pinned",
      verifyAccount: async () => {
        verified++;
      },
      retrieveIntent: async (id) => {
        retrieved++;
        return {
          ...(await f.provider.retrieveIntent(id)),
          metadata: { attempt_id: f.attempt.id, booking_id: f.bookingId },
        };
      },
    };
    const prepared = await preparePayment(f.actor, f.bookingId, provider);
    expect(prepared.client_secret).toBeTruthy();
    expect(verified).toBe(1);
    expect(retrieved).toBe(1);
    expect(
      (
        await one(
          pool,
          "select provider_account_id from private.payment_attempts where id=$1",
          [f.attempt.id],
        )
      ).provider_account_id,
    ).toBe("acct_checkout_pinned");
    await expect(
      preparePayment(f.actor, f.bookingId, {
        ...provider,
        accountId: "acct_changed",
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(verified).toBe(1);
    expect(retrieved).toBe(1);
  });
  it("withholds checkout when provider account proof or intent metadata mismatches", async () => {
    const f = await paymentFixture();
    let gets = 0;
    const provider: PaymentProvider = {
      ...f.provider,
      accountId: "acct_checkout_proof",
      verifyAccount: async () => {
        throw Error("Wrong provider account");
      },
      retrieveIntent: async (id) => {
        gets++;
        return {
          ...(await f.provider.retrieveIntent(id)),
          metadata: { attempt_id: randomUUID(), booking_id: f.bookingId },
        };
      },
    };
    await expect(
      preparePayment(f.actor, f.bookingId, provider),
    ).rejects.toMatchObject({ status: 503 });
    expect(gets).toBe(0);
    await expect(
      preparePayment(f.actor, f.bookingId, {
        ...provider,
        verifyAccount: async () => {},
      }),
    ).rejects.toMatchObject({ status: 502 });
    expect(
      (
        await one(
          pool,
          "select status from private.payment_attempts where id=$1",
          [f.attempt.id],
        )
      ).status,
    ).toBe("review_required");
  });

  it("reuses the durable attempt after an ambiguous provider response", async () => {
    const j = await createJob(240 + paymentFixtureNumber++);
    const q = await call(`/v1/jobs/${j.id}/quotes`, "a", "POST", {
      amount: 15000,
    });
    const b = await call(`/v1/quotes/${q.data.id}/select`, "club", "POST", {
      version: q.data.version,
    });
    const actor = await one(pool, "select * from public.profiles where id=$1", [
      ids.club,
    ]);
    const fake = fixtureProvider();
    let interrupted = true;
    const flaky: PaymentProvider = {
      ...fake.provider,
      async createIntent(a) {
        const result = await fake.provider.createIntent(a);
        if (interrupted) {
          interrupted = false;
          throw new Error("Synthetic response lost");
        }
        return result;
      },
    };
    await expect(preparePayment(actor, b.data.id, flaky)).rejects.toMatchObject(
      { status: 503 },
    );
    const stored = await one(
      pool,
      "select * from private.payment_attempts where booking_id=$1",
      [b.data.id],
    );
    expect(stored.status).toBe("creating");
    expect(stored.provider_object_id).toBeNull();
    const next = await preparePayment(actor, b.data.id, flaky);
    expect(next.attempt_id).toBe(stored.id);
    expect(new Set(fake.created.map((x) => x.id)).size).toBe(1);
    expect((await call(`/v1/bookings/${b.data.id}`, "club")).data.status).toBe(
      "awaiting_payment",
    );
  });

  it("creates one server-priced intent mapping and blocks simulator bypass", async () => {
    const f = await paymentFixture();
    expect(f.created).toHaveLength(1);
    expect(f.created[0].amount).toBe(16500);
    expect(f.prepared.currency).toBe("eur");
    const retry = await preparePayment(f.actor, f.bookingId, f.provider);
    expect(retry.attempt_id).toBe(f.prepared.attempt_id);
    expect(f.created).toHaveLength(1);
    const foreign = await one(
      pool,
      "select * from public.profiles where id=$1",
      [ids.b],
    );
    await expect(
      preparePayment(foreign, f.bookingId, f.provider),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      (
        await call(`/v1/bookings/${f.bookingId}/pay`, "club", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(
          `/v1/bookings/${f.bookingId}/payment-intent`,
          "club",
          "POST",
          {},
        )
      ).status,
    ).toBe(503);
  });
  it("exposes checkout availability only to the payer and rejects client-controlled checkout fields", async () => {
    const f = await paymentFixture();
    const payer = await call(`/v1/bookings/${f.bookingId}`, "club");
    expect(payer.data.checkout).toMatchObject({
      mode: "stripe_test",
      available: false,
    });
    expect(payer.data.practitioner.email).toBeUndefined();
    expect(
      (await call(`/v1/bookings/${f.bookingId}`, "a")).data.checkout,
    ).toBeUndefined();
    for (const who of ["a", "b", "admin"]) {
      expect(
        (
          await call(
            `/v1/bookings/${f.bookingId}/payment-intent`,
            who,
            "POST",
            {},
          )
        ).status,
      ).toBe(403);
    }
    expect(
      (await call(`/v1/bookings/${f.bookingId}/payment-intent`, "", "POST", {}))
        .status,
    ).toBe(401);
    for (const payload of [
      { amount: 1 },
      { payer_id: ids.a },
      { status: "succeeded" },
      { provider: "local_simulator" },
    ]) {
      expect(
        (
          await call(
            `/v1/bookings/${f.bookingId}/payment-intent`,
            "club",
            "POST",
            payload,
          )
        ).status,
      ).toBe(400);
    }
    const response = await fetch(
      `http://127.0.0.1:4100/api/v1/bookings/${f.bookingId}/payment-intent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tokens.club}`,
        },
        body: "{}",
      },
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("withholds client secrets for pending or successful provider responses without confirming the booking", async () => {
    const f = await paymentFixture();
    for (const status of ["processing", "succeeded"]) {
      const result = await preparePayment(f.actor, f.bookingId, {
        ...f.provider,
        async retrieveIntent(id) {
          return { ...(await f.provider.retrieveIntent(id)), status };
        },
      });
      expect(result.status).toBe(status);
      expect(result.client_secret).toBeNull();
      const current = await one(
        pool,
        "select status,payment_status,identity_revealed_at from public.bookings where id=$1",
        [f.bookingId],
      );
      expect(current).toMatchObject({
        status: "awaiting_payment",
        payment_status: "pending",
        identity_revealed_at: null,
      });
    }
  });

  it("keeps the durable mapping but withholds checkout if a reservation expires during the provider call", async () => {
    const f = await paymentFixture();
    await expect(
      preparePayment(f.actor, f.bookingId, {
        ...f.provider,
        async retrieveIntent(id) {
          await pool.query(
            "update public.bookings set reserved_until=now()-interval '1 second' where id=$1",
            [f.bookingId],
          );
          return f.provider.retrieveIntent(id);
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
    const stored = await one(
      pool,
      "select provider_object_id from private.payment_attempts where id=$1",
      [f.attempt.id],
    );
    expect(stored.provider_object_id).toBe(f.attempt.provider_object_id);
    expect(
      (
        await one(
          pool,
          "select identity_revealed_at from public.bookings where id=$1",
          [f.bookingId],
        )
      ).identity_revealed_at,
    ).toBeNull();
  });

  it("withholds checkout when practitioner eligibility changes during the provider call", async () => {
    const f = await paymentFixture();
    try {
      await expect(
        preparePayment(f.actor, f.bookingId, {
          ...f.provider,
          async retrieveIntent(id) {
            await pool.query(
              "update public.profiles set verification_status='suspended' where id=$1",
              [ids.a],
            );
            return f.provider.retrieveIntent(id);
          },
        }),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      await pool.query(
        "update public.profiles set verification_status='verified' where id=$1",
        [ids.a],
      );
    }
    expect(
      (
        await one(
          pool,
          "select identity_revealed_at from public.bookings where id=$1",
          [f.bookingId],
        )
      ).identity_revealed_at,
    ).toBeNull();
  });

  it("rejects unusable provider secrets and canceled intents before returning checkout credentials", async () => {
    const f = await paymentFixture();
    for (const patch of [
      { client_secret: null },
      { client_secret: "pi_other_secret_bad" },
      { status: "canceled" },
    ]) {
      await expect(
        preparePayment(f.actor, f.bookingId, {
          ...f.provider,
          async retrieveIntent(id) {
            return { ...(await f.provider.retrieveIntent(id)), ...patch };
          },
        }),
      ).rejects.toMatchObject({ status: patch.status ? 409 : 502 });
    }
  });

  it("rejects forged, expired, live-mode and connected-account callbacks before persistence", async () => {
    const f = await paymentFixture();
    const e = providerEnvelope("payment_intent.succeeded", paymentObject(f));
    expect(
      (await sendProviderEvent(e, { signature: "t=1,v1=forged" })).status,
    ).toBe(400);
    expect(
      (
        await sendProviderEvent(e, {
          timestamp: Math.floor(Date.now() / 1000) - 600,
        })
      ).status,
    ).toBe(400);
    expect((await sendProviderEvent({ ...e, livemode: true })).status).toBe(
      400,
    );
    expect(
      (await sendProviderEvent({ ...e, account: "acct_unrelated" })).status,
    ).toBe(400);
    expect(
      await one(pool, "select 1 from private.provider_events where id=$1", [
        e.id,
      ]),
    ).toBeUndefined();
    expect(
      (await call(`/v1/bookings/${f.bookingId}`, "club")).data.practitioner
        .name,
    ).toBe("Identity available after payment");
  });
  it("deduplicates callback retries and distinct success events into one capture and one confirmation", async () => {
    const f = await paymentFixture();
    const e = providerEnvelope("payment_intent.succeeded", paymentObject(f));
    const results = await Promise.all([
      sendProviderEvent(e),
      sendProviderEvent(e),
      sendProviderEvent(
        providerEnvelope("payment_intent.succeeded", paymentObject(f)),
      ),
    ]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    await processProviderEvents();
    const b = (await call(`/v1/bookings/${f.bookingId}`, "club")).data;
    expect(b.status).toBe("confirmed");
    expect(b.simulated).toBe(false);
    expect(b.practitioner.name).toBe("Sarah O’Brien");
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where booking_id=$1 and kind='fixture'",
          [f.bookingId],
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='booking.confirmed'",
          [f.bookingId],
        )
      ).n,
    ).toBe(1);
    const old = providerEnvelope(
      "payment_intent.payment_failed",
      paymentObject(f, "requires_payment_method"),
      { created: e.created - 100 },
    );
    expect((await sendProviderEvent(old)).status).toBe(200);
    await processProviderEvents();
    expect(
      (await call(`/v1/bookings/${f.bookingId}`, "club")).data.payment_status,
    ).toBe("paid");
  });
  it("holds amount/currency mismatches without granting identity access", async () => {
    for (const patch of [
      { amount: 16501, amount_received: 16501 },
      { currency: "usd" },
    ]) {
      const f = await paymentFixture();
      const e = providerEnvelope(
        "payment_intent.succeeded",
        paymentObject(f, "succeeded", patch),
      );
      expect((await sendProviderEvent(e)).status).toBe(200);
      await processProviderEvents();
      // The retained API worker can own the SKIP LOCKED row. Wait for its
      // committed outcome; a single drain call is not a completion barrier.
      await expect
        .poll(
          async () =>
            (
              await one(
                pool,
                "select status from private.provider_events where id=$1",
                [e.id],
              )
            )?.status,
          { timeout: 3000, interval: 50 },
        )
        .toBe("review");
      expect(
        (await call(`/v1/bookings/${f.bookingId}`, "club")).data.practitioner
          .name,
      ).toBe("Identity available after payment");
      expect(
        (
          await one(
            pool,
            "select status from private.payment_attempts where id=$1",
            [f.attempt.id],
          )
        ).status,
      ).toBe("review_required");
    }
  });
  it("does not displace a newer booking when an expired reservation is paid late", async () => {
    const f = await paymentFixture();
    await pool.query(
      "update public.bookings set reserved_until=now()-interval '1 minute' where id=$1",
      [f.bookingId],
    );
    await schedule();
    const q = await call(`/v1/jobs/${f.j.id}/quotes`, "b", "POST", {
      amount: 17000,
    });
    expect(q.status).toBe(201);
    const next = await call(`/v1/quotes/${q.data.id}/select`, "club", "POST", {
      version: q.data.version,
    });
    expect(next.status).toBe(200);
    expect(
      (
        await call(`/v1/bookings/${next.data.id}/pay`, "club", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await sendProviderEvent(
          providerEnvelope("payment_intent.succeeded", paymentObject(f)),
        )
      ).status,
    ).toBe(200);
    await processProviderEvents();
    await schedule();
    const late = (await call(`/v1/bookings/${f.bookingId}`, "club")).data;
    expect(late.status).toBe("cancelled");
    expect(late.payment_status).toBe("review_required");
    expect(late.practitioner.name).toBe("Identity available after payment");
    const current = (await call(`/v1/bookings/${next.data.id}`, "club")).data;
    expect(current.status).toBe("confirmed");
    expect(current.practitioner.name).toBe("Conor Walsh");
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='payment.late_success_review'",
          [f.bookingId],
        )
      ).n,
    ).toBe(1);
  });
  it("keeps action-required/processing/failed states private and ignores stale state changes", async () => {
    const f = await paymentFixture();
    const now = Math.floor(Date.now() / 1000);
    for (const [type, status, created] of [
      ["requires_action", "requires_action", now],
      ["processing", "processing", now + 1],
      ["payment_failed", "requires_payment_method", now - 1],
    ]) {
      expect(
        (
          await sendProviderEvent(
            providerEnvelope(
              `payment_intent.${type}`,
              paymentObject(f, String(status)),
              { created },
            ),
          )
        ).status,
      ).toBe(200);
      await processProviderEvents();
    }
    const b = (await call(`/v1/bookings/${f.bookingId}`, "club")).data;
    expect(b.payment_status).toBe("processing");
    expect(b.practitioner.name).toBe("Identity available after payment");
  });
  it("retains a minimal event projection and rejects conflicting reuse of a provider event id", async () => {
    const f = await paymentFixture();
    const e = providerEnvelope(
      "payment_intent.processing",
      paymentObject(f, "processing", {
        client_secret: "sensitive-fixture-secret",
        customer: { email: "private@example.test" },
        metadata: { sensitive: "must-not-store" },
      }),
    );
    expect((await sendProviderEvent(e)).status).toBe(200);
    const stored = await one(
      pool,
      "select payload from private.provider_events where id=$1",
      [e.id],
    );
    expect(stored.payload.client_secret).toBeUndefined();
    expect(stored.payload.customer).toBeUndefined();
    expect(stored.payload.metadata).toBeUndefined();
    expect(
      (
        await sendProviderEvent({
          ...e,
          data: { object: paymentObject(f, "processing", { amount: 999 }) },
        })
      ).status,
    ).toBe(409);
  });
  it("defers refund-before-success and records partial/full refunds once without simulator settlement", async () => {
    const f = await paymentFixture();
    const refund = {
      id: `re_local_${randomUUID()}`,
      object: "refund",
      payment_intent: f.attempt.provider_object_id,
      amount: 5000,
      currency: "eur",
      status: "succeeded",
    };
    const re = providerEnvelope("refund.updated", refund);
    expect((await sendProviderEvent(re)).status).toBe(200);
    await processProviderEvents();
    expect(
      (
        await one(
          pool,
          "select status from private.provider_events where id=$1",
          [re.id],
        )
      ).status,
    ).toBe("pending");
    expect(
      (
        await sendProviderEvent(
          providerEnvelope("payment_intent.succeeded", paymentObject(f)),
        )
      ).status,
    ).toBe(200);
    await processProviderEvents();
    await pool.query(
      "update private.provider_events set next_attempt_at=now() where id=$1",
      [re.id],
    );
    await processProviderEvents();
    expect(
      (await call(`/v1/bookings/${f.bookingId}`, "club")).data.payment_status,
    ).toBe("partially_refunded");
    expect(
      (await sendProviderEvent(providerEnvelope("refund.updated", refund)))
        .status,
    ).toBe(200);
    await processProviderEvents();
    const finalRefund = {
      ...refund,
      id: `re_local_${randomUUID()}`,
      amount: 11500,
    };
    expect(
      (await sendProviderEvent(providerEnvelope("refund.updated", finalRefund)))
        .status,
    ).toBe(200);
    await processProviderEvents();
    const b = (await call(`/v1/bookings/${f.bookingId}`, "club")).data;
    expect(b.payment_status).toBe("refunded");
    expect(b.payout_status).toBe("paused");
    expect(b.status).toBe("disputed");
    expect(
      (
        await one(
          pool,
          "select sum(amount)::int n from public.payments where booking_id=$1 and kind='refund'",
          [f.bookingId],
        )
      ).n,
    ).toBe(16500);
    expect(
      (
        await call(`/v1/admin/cases/${b.cases[0].id}`, "admin", "POST", {
          action: "cancel_refund",
          resolution: "Synthetic review only",
        })
      ).status,
    ).toBe(409);
    const excessive = providerEnvelope("refund.updated", {
      ...refund,
      id: `re_local_${randomUUID()}`,
      amount: 1,
    });
    await sendProviderEvent(excessive);
    await processProviderEvents();
    expect(
      (
        await one(
          pool,
          "select status from private.provider_events where id=$1",
          [excessive.id],
        )
      ).status,
    ).toBe("review");
  });
  it("holds unmatched events after bounded retries and acknowledges unsupported types without business changes", async () => {
    const e = providerEnvelope("payment_intent.succeeded", {
      id: `pi_unmatched_${randomUUID()}`,
      amount: 16500,
      amount_received: 16500,
      currency: "eur",
      status: "succeeded",
    });
    expect((await sendProviderEvent(e)).status).toBe(200);
    await processProviderEvents();
    expect(
      (
        await one(
          pool,
          "select status from private.provider_events where id=$1",
          [e.id],
        )
      ).status,
    ).toBe("pending");
    await pool.query(
      "update private.provider_events set attempts=5,next_attempt_at=now() where id=$1",
      [e.id],
    );
    await processProviderEvents();
    expect(
      (
        await one(
          pool,
          "select status from private.provider_events where id=$1",
          [e.id],
        )
      ).status,
    ).toBe("review");
    const ignored = providerEnvelope("charge.updated", {
      id: `ch_unrelated_${randomUUID()}`,
    });
    expect((await sendProviderEvent(ignored)).status).toBe(200);
    expect(
      (
        await one(
          pool,
          "select status from private.provider_events where id=$1",
          [ignored.id],
        )
      ).status,
    ).toBe("ignored");
  });
});

describe("Email delivery failure boundaries", () => {
  beforeAll(() => waitForSharedIPBudget(), 65000);
  const fixtureIds: string[] = [];
  const capturedIds = new Set<string>();
  const transport = nodemailer.createTransport({
    host: "127.0.0.1",
    port: 55425,
    secure: false,
    ignoreTLS: true,
  });
  async function capture(mail: any) {
    await transport.sendMail(mail);
    const query = new URLSearchParams({
      query: `message-id:${mail.messageId.replace(/[<>]/g, "")}`,
      limit: "10",
    });
    const found = await (
      await fetch(`http://127.0.0.1:55424/api/v1/search?${query}`)
    ).json();
    for (const m of found.messages) capturedIds.add(m.ID);
  }
  async function claimedEmail(category = "SECURITY") {
    return transaction(async (db) => {
      const event = await one(
        db,
        "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
        [ids.club, [ids.club]],
      );
      fixtureIds.push(event.id);
      const note = await one(
        db,
        "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic worker check','Local delivery fixture','/profile',$3) returning id",
        [event.id, ids.club, category],
      );
      return one(
        db,
        "insert into private.deliveries(notification_id,user_id,channel,status,attempts,next_attempt_at,claim_token,claimed_at,lease_expires_at) values($1,$2,'email','sending',1,now()+interval '1 day',gen_random_uuid(),now(),now()+interval '60 seconds') returning id,attempts,claim_token",
        [note.id, ids.club],
      );
    });
  }
  afterAll(async () => {
    transport.close();
    if (capturedIds.size) {
      const deleted = await fetch("http://127.0.0.1:55424/api/v1/messages", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ IDs: [...capturedIds] }),
      });
      expect(deleted.ok).toBe(true);
    }
    await transaction(async (db) => {
      await db.query(
        "delete from private.audit where resource_id in (select d.id from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]))",
        [fixtureIds],
      );
      await db.query(
        "select id from private.outbox where id=any($1::uuid[]) for update",
        [fixtureIds],
      );
      await db.query(
        "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
        [fixtureIds],
      );
      await db.query(
        "delete from public.notifications where event_id=any($1::uuid[])",
        [fixtureIds],
      );
      await db.query("delete from private.outbox where id=any($1::uuid[])", [
        fixtureIds,
      ]);
    });
  });
  it("retries a failed preflight without SMTP and still processes the next delivery", async () => {
    const d = await claimedEmail(),
      healthy = await claimedEmail();
    const send = vi.fn(async () => ({ messageId: "offline-fixture" }));
    const query = vi.spyOn(pool, "query");
    query.mockRejectedValueOnce(
      Object.assign(
        new Error("Synthetic database failure with private detail"),
        { code: "08006" },
      ) as never,
    );
    try {
      await deliverClaimedEmail(d, send);
    } finally {
      query.mockRestore();
    }
    expect(send).not.toHaveBeenCalled();
    const result = await one(
      pool,
      "select * from private.deliveries where id=$1",
      [d.id],
    );
    expect(result.status).toBe("queued");
    expect(result.error).toBe("Delivery preflight failed before SMTP");
    expect(new Date(result.next_attempt_at).getTime()).toBeGreaterThan(
      Date.now(),
    );
    await deliverClaimedEmail(healthy, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          healthy.id,
        ])
      ).status,
    ).toBe("accepted");
  });
  it("rechecks preferences after claim while keeping essential email and inbox records", async () => {
    const optional = await claimedEmail("MESSAGE"),
      essential = await claimedEmail();
    const before = (
      await one(pool, "select notifications from public.profiles where id=$1", [
        ids.club,
      ])
    ).notifications;
    const send = vi.fn(async () => ({ messageId: "offline-essential" }));
    try {
      await pool.query(
        "update public.profiles set notifications=$2 where id=$1",
        [ids.club, { ...before, messages: false }],
      );
      await deliverClaimedEmail(optional, send);
      expect(send).not.toHaveBeenCalled();
      expect(
        (
          await one(
            pool,
            "select d.status,n.id from private.deliveries d join public.notifications n on n.id=d.notification_id where d.id=$1",
            [optional.id],
          )
        ).status,
      ).toBe("suppressed");
      await deliverClaimedEmail(essential, send);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await pool.query(
        "update public.profiles set notifications=$2 where id=$1",
        [ids.club, before],
      );
    }
  });
  it("holds uncertain SMTP acceptance and refuses automatic replay", async () => {
    const d = await claimedEmail();
    const send = vi.fn(async () => {
      throw Object.assign(new Error("Lost connection after DATA"), {
        code: "ETIMEDOUT",
      });
    });
    await deliverClaimedEmail(d, send);
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          d.id,
        ])
      ).status,
    ).toBe("ambiguous");
    await deliverClaimedEmail(d, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      (await call(`/v1/admin/deliveries/${d.id}/retry`, "admin", "POST", {}))
        .status,
    ).toBe(409);
  });
  it("bounds definitively rejected SMTP attempts and redacts provider error details", async () => {
    const d = await claimedEmail();
    await pool.query("update private.deliveries set attempts=6 where id=$1", [
      d.id,
    ]);
    await deliverClaimedEmail({ ...d, attempts: 6 }, async () => {
      throw Object.assign(new Error("Private recipient rejected"), {
        responseCode: 550,
      });
    });
    const result = await one(
      pool,
      "select status,error from private.deliveries where id=$1",
      [d.id],
    );
    expect(result).toEqual({
      status: "failed",
      error: "SMTP rejected or unavailable",
    });
  });

  it("reconciles a lost SMTP response with real local evidence once, behind admin MFA", async () => {
    const d = await claimedEmail();
    const send = vi.fn(async (mail) => {
      await capture(mail);
      throw Object.assign(new Error("Synthetic lost response after capture"), {
        code: "ETIMEDOUT",
      });
    });
    await deliverClaimedEmail(d, send);
    const path = `/v1/admin/deliveries/${d.id}/reconcile`;
    for (const [who, status] of [
      ["", 401],
      ["club", 403],
      ["adminPassword", 403],
    ] as const)
      expect((await call(path, who, "POST", {})).status).toBe(status);
    expect(
      (await call(path, "admin", "POST", { capture_id: "browser-evidence" }))
        .status,
    ).toBe(400);
    const responses = await Promise.all([
      call(path, "admin", "POST", {}),
      call(path, "admin", "POST", {}),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(responses.map((r) => r.data.outcome).sort()).toEqual([
      "already_resolved",
      "matched",
    ]);
    const saved = await one(
      pool,
      "select d.*,n.read_at from private.deliveries d join public.notifications n on n.id=d.notification_id where d.id=$1",
      [d.id],
    );
    expect(saved.status).toBe("accepted");
    expect(saved.capture_id).toBeTruthy();
    expect(saved.reconciled_by).toBe(ids.admin);
    expect(saved.smtp_message_id).toContain(d.claim_token);
    expect(saved.smtp_recipient).toBe("club@example.test");
    expect(saved.provider_id).toBe(saved.smtp_message_id);
    expect(saved.read_at).toBeNull();
    expect(saved.attempts).toBe(1);
    expect(
      await rows(
        pool,
        "select id from private.audit where resource_id=$1 and event='delivery.reconciled'",
        [d.id],
      ),
    ).toHaveLength(1);
    await deliverClaimedEmail(d, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      (await call(`/v1/admin/deliveries/${d.id}/retry`, "admin", "POST", {}))
        .status,
    ).toBe(409);
  });

  it("holds missing capture and older attempts without inferring evidence or resending", async () => {
    const missing = await claimedEmail(),
      legacy = await claimedEmail();
    await deliverClaimedEmail(missing, async () => {
      throw new Error("No captured response");
    });
    await pool.query(
      "update private.deliveries set status='ambiguous',claim_token=null,lease_expires_at=null where id=$1",
      [legacy.id],
    );
    for (const [d, outcome] of [
      [missing, "not_found"],
      [legacy, "legacy"],
    ] as const) {
      const response = await call(
        `/v1/admin/deliveries/${d.id}/reconcile`,
        "admin",
        "POST",
        {},
      );
      expect(response.status).toBe(200);
      expect(response.data).toMatchObject({ outcome, status: "ambiguous" });
      expect(
        (
          await one(pool, "select status from private.deliveries where id=$1", [
            d.id,
          ])
        ).status,
      ).toBe("ambiguous");
      expect(
        (await call(`/v1/admin/deliveries/${d.id}/retry`, "admin", "POST", {}))
          .status,
      ).toBe(409);
    }
  });

  it("holds actual local captures with the wrong recipient or duplicate messages", async () => {
    for (const kind of ["mismatch", "multiple"]) {
      const d = await claimedEmail();
      await deliverClaimedEmail(d, async (mail) => {
        if (kind === "mismatch")
          await capture({ ...mail, to: "wrong-evidence@example.test" });
        else {
          await capture(mail);
          await capture(mail);
        }
        throw new Error("Synthetic uncertain response");
      });
      const response = await call(
        `/v1/admin/deliveries/${d.id}/reconcile`,
        "admin",
        "POST",
        {},
      );
      expect(response.status).toBe(200);
      expect(response.data).toMatchObject({
        outcome: kind,
        status: "ambiguous",
      });
      expect(
        (
          await one(
            pool,
            "select capture_id from private.deliveries where id=$1",
            [d.id],
          )
        ).capture_id,
      ).toBeNull();
    }
  });
});

describe("Verified email onboarding", () => {
  beforeAll(async () => {
    // Security/recovery scenarios consume the same IP budget as real clients.
    // Keep the production throttle intact and start this auth-heavy group in
    // a fresh window rather than increasing limits to accommodate test traffic.
    await new Promise((resolve) => setTimeout(resolve, 60000));
  }, 65000);
  const createdUsers: string[] = [];
  const signupCaptureIds = new Set<string>();
  const password = "SignupSynthetic!2026";
  async function verificationMail(email: string, exclude?: string) {
    let message: any;
    for (let n = 0; n < 30; n++) {
      const inbox = (await (
        await fetch("http://127.0.0.1:55424/api/v1/messages")
      ).json()) as any;
      message = inbox.messages.find(
        (m: any) =>
          m.ID !== exclude &&
          m.Subject === "Verify your Pitchside Physio email" &&
          m.To?.some((to: any) => to.Address === email),
      );
      if (message) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(!!message, "Expected a captured signup verification email").toBe(
      true,
    );
    const mail = (await (
      await fetch(`http://127.0.0.1:55424/api/v1/message/${message.ID}`)
    ).json()) as any;
    const code = mail.HTML.match(
      /data-verification-code[^>]*>\s*(\d{6})\s*</,
    )?.[1];
    expect(
      !!code,
      "Expected a six-digit code in the local email template",
    ).toBe(true);
    signupCaptureIds.add(message.ID);
    return { code, id: message.ID };
  }
  afterAll(async () => {
    for (const id of createdUsers) {
      await transaction(async (db) => {
        const events = await rows(
          db,
          "select id from private.outbox where resource_id=$1 for update",
          [id],
        );
        const eventIds = events.map((e) => e.id);
        // Practitioner registration also alerts administrators. Remove every
        // receipt for this fixture's events before deleting its outbox rows.
        const deliveries = await rows(
          db,
          "select d.* from private.deliveries d left join public.notifications n on n.id=d.notification_id where d.user_id=$1 or n.event_id=any($2::uuid[])",
          [id, eventIds],
        );
        for (const d of deliveries) {
          if (!d.smtp_message_id) continue;
          const capture = await findLocalCapture(d);
          if (capture.outcome === "matched")
            signupCaptureIds.add(capture.capture_id);
        }
        await db.query(
          "delete from private.deliveries where user_id=$1 or notification_id in(select id from public.notifications where event_id=any($2::uuid[]))",
          [id, eventIds],
        );
        await db.query(
          "delete from public.notifications where user_id=$1 or event_id=any($2::uuid[])",
          [id, eventIds],
        );
        await db.query("delete from private.outbox where resource_id=$1", [id]);
        await db.query(
          "delete from private.audit where actor_id=$1 or resource_id=$1",
          [id],
        );
        await db.query("delete from public.profiles where id=$1", [id]);
      });
      await pool.query("delete from private.auth_email_jobs where user_id=$1", [
        id,
      ]);
      await authAdmin.auth.admin.deleteUser(id);
    }
    if (signupCaptureIds.size) {
      const deleted = await fetch("http://127.0.0.1:55424/api/v1/messages", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ IDs: [...signupCaptureIds] }),
      });
      expect(deleted.ok).toBe(true);
    }
  });
  it("requires a captured signup code before sign-in, emits verification once and preserves an existing profile", async () => {
    const email = `signup-${randomUUID()}@example.test`;
    const body = {
      email,
      password,
      full_name: "Synthetic signup",
      profession: "Physiotherapist",
      county: "Cork",
      is_admin: true,
      verification_status: "verified",
    };
    const result = await call("/auth/register", "", "POST", body);
    expect(result.status).toBe(202);
    expect(result.data.session).toBeUndefined();
    const p = await one(
      pool,
      "select p.*,u.email_confirmed_at from public.profiles p join auth.users u on u.id=p.id where p.email=$1",
      [email],
    );
    expect(!!p).toBe(true);
    createdUsers.push(p.id);
    expect(p.email_confirmed_at).toBeNull();
    expect(p.is_admin).toBe(false);
    expect(p.verification_status).toBe("pending");
    expect(
      (await call("/auth/login", "", "POST", { email, password })).status,
    ).toBe(401);
    expect(
      await rows(
        pool,
        "select id from private.outbox where event_type='account.practitioner_registered' and resource_id=$1",
        [p.id],
      ),
    ).toHaveLength(0);
    const mail = await verificationMail(email);
    const wrong = mail.code === "000000" ? "111111" : "000000";
    expect(
      (await call("/auth/verify-email", "", "POST", { email, code: wrong }))
        .status,
    ).toBe(400);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where event_type='auth.email_verified' and resource_id=$1",
          [p.id],
        )
      ).n,
    ).toBe(0);
    expect(
      (
        await call("/auth/recover-code", "", "POST", {
          email,
          code: mail.code,
          password: "WrongPurpose!2026",
        })
      ).status,
    ).toBe(401);
    const verified = await call("/auth/verify-email", "", "POST", {
      email,
      code: mail.code,
      native: true,
    });
    expect(verified.status).toBe(200);
    tokens.signup = verified.data.session.access_token;
    expect((await call("/v1/me", "signup")).data.id).toBe(p.id);
    expect(await directRead("profiles", "signup")).toEqual([{ id: p.id }]);
    expect(
      (await call("/auth/verify-email", "", "POST", { email, code: mail.code }))
        .status,
    ).toBe(400);
    const duplicate = await call("/auth/register", "", "POST", {
      ...body,
      full_name: "Overwritten name",
      password: "AttackerPassword!2026",
    });
    expect(duplicate.status).toBe(202);
    expect(duplicate.data).toEqual(result.data);
    expect(
      (
        await one(pool, "select full_name from public.profiles where id=$1", [
          p.id,
        ])
      ).full_name,
    ).toBe("Synthetic signup");
    expect(
      (await createAuthClient().auth.signInWithPassword({ email, password }))
        .error,
    ).toBeNull();
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where event_type='auth.email_verified' and resource_id=$1",
          [p.id],
        )
      ).n,
    ).toBe(1);
    const registrationAlerts = await rows(
      pool,
      "select recipient_ids from private.outbox where event_type='account.practitioner_registered' and resource_id=$1",
      [p.id],
    );
    expect(registrationAlerts).toHaveLength(1);
    expect(registrationAlerts[0].recipient_ids.length).toBeGreaterThan(0);
    expect(registrationAlerts[0].recipient_ids).not.toContain(p.id);
    // Force the admin receipt to exist before teardown instead of relying on
    // whether the retained worker happens to win the race with cleanup.
    let registrationReceipts = 0;
    for (let i = 0; i < 20 && registrationReceipts === 0; i++) {
      await processEvents();
      registrationReceipts = (await one(
        pool,
        "select count(*)::int n from public.notifications n join private.outbox e on e.id=n.event_id where e.resource_id=$1 and e.event_type='account.practitioner_registered'",
        [p.id],
      ))!.n;
    }
    expect(registrationReceipts).toBeGreaterThan(0);
    // A still-signed session cannot bypass a subsequently revoked email proof.
    await pool.query(
      "update auth.users set email_confirmed_at=null where id=$1",
      [p.id],
    );
    expect((await call("/v1/me", "signup")).status).toBe(401);
    expect(await directRead("profiles", "signup")).toEqual([]);
  }, 15000);
  it("provisions only safe profile fields for direct Auth signup and resends a usable code", async () => {
    const email = `direct-signup-${randomUUID()}@example.test`;
    const client = createAuthClient();
    const signup = await client.auth.signUp({
      email,
      password,
      options: {
        data: {
          pitchside_onboarding: "v1",
          full_name: "Direct synthetic signup",
          profession: "Student",
          county: "Galway",
          is_admin: true,
          verification_status: "verified",
          notifications: { email: false },
        },
      },
    });
    expect(signup.error).toBeNull();
    expect(signup.data.session).toBeNull();
    const id = signup.data.user!.id;
    createdUsers.push(id);
    const p = await one(pool, "select * from public.profiles where id=$1", [
      id,
    ]);
    expect(p.is_admin).toBe(false);
    expect(p.verification_status).toBe("pending");
    expect(p.profession).toBe("Student");
    expect(p.notifications.email).toBe(true);
    const firstMail = await verificationMail(email);
    await pool.query(
      "update auth.users set confirmation_sent_at=now()-interval '2 minutes' where id=$1",
      [id],
    );
    expect(
      (await call("/auth/resend-verification", "", "POST", { email })).status,
    ).toBe(200);
    const latest = await verificationMail(email, firstMail.id);
    const checked = await client.auth.verifyOtp({
      email,
      token: latest.code,
      type: "signup",
    });
    expect(checked.error).toBeNull();
    expect(
      (
        await client.auth.updateUser({
          data: { is_admin: true, verification_status: "verified" },
        })
      ).error,
    ).toBeNull();
    expect(
      await one(
        pool,
        "select is_admin,verification_status from public.profiles where id=$1",
        [id],
      ),
    ).toEqual({ is_admin: false, verification_status: "pending" });
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='auth.email_verified'",
          [id],
        )
      ).n,
    ).toBe(1);
  }, 15000);
  it("does not reveal whether a resend address exists or is already verified", async () => {
    const absent = await call("/auth/resend-verification", "", "POST", {
      email: `absent-${randomUUID()}@example.test`,
    });
    const known = await call("/auth/resend-verification", "", "POST", {
      email: "club@example.test",
    });
    expect(absent.status).toBe(200);
    expect(known).toEqual(absent);
  });
});

describe("Organisation and administrator role matrix", () => {
  let org: string, shared: any, authored: any, candidateA: any, candidateB: any;
  let threadA: string, threadB: string;
  const emails: Record<string, string> = {};
  async function memberRole(role: string) {
    return call(
      `/v1/organisations/${org}/members/${ids.manager}`,
      "owner",
      "POST",
      { role },
    );
  }
  beforeAll(async () => {
    for (const role of ["owner", "manager", "finance"]) {
      emails[role] = `role-${role}-${randomUUID()}@example.test`;
      const created = await authAdmin.auth.admin.createUser({
        email: emails[role],
        password: localDemoPassword(),
        email_confirm: true,
      });
      expect(created.error).toBeNull();
      const id = created.data.user!.id;
      roleAuditUsers.push(id);
      ids[role] = id;
      await pool.query(
        "insert into public.profiles(id,email,full_name,profession) values($1,$2,$3,'Club organiser')",
        [id, emails[role], `Synthetic ${role}`],
      );
      const login = await call("/auth/login", "", "POST", {
        email: emails[role],
        password: localDemoPassword(),
        native: true,
      });
      expect(login.status, login.data.error).toBe(200);
      tokens[role] = login.data.session.access_token;
    }
    const created = await call("/v1/organisations", "owner", "POST", {
      name: "Synthetic role audit club",
      county: "Dublin",
    });
    expect(created.status).toBe(201);
    org = created.data.id;
    roleAuditOrgs.push(org);
    for (const role of ["manager", "finance"]) {
      expect(
        (
          await call(`/v1/organisations/${org}/invite`, "owner", "POST", {
            email: emails[role],
            role,
          })
        ).status,
      ).toBe(200);
      const invitation = (
        await call("/v1/organisations", role)
      ).data.invitations.find(
        (i: any) => i.name === "Synthetic role audit club",
      );
      expect(invitation).toBeTruthy();
      expect(
        (
          await call(
            `/v1/invitations/${invitation.id}/respond`,
            "club",
            "POST",
            { accept: true },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await call(`/v1/invitations/${invitation.id}/respond`, role, "POST", {
            accept: true,
          })
        ).status,
      ).toBe(200);
    }
    for (const role of ["owner", "manager"]) {
      const start = new Date(
        Date.now() + (role === "owner" ? 310 : 311) * 86400000,
      );
      const created = await call("/v1/jobs", role, "POST", {
        title: `Synthetic team role fixture ${randomUUID()}`,
        sport: "Rugby",
        county: "Dublin",
        venue: "Synthetic club ground",
        starts_at: start.toISOString(),
        ends_at: new Date(+start + 7200000).toISOString(),
        arrival_at: new Date(+start - 1800000).toISOString(),
        description: "Synthetic role audit fixture, no real booking.",
        contact_name: "Private club contact",
        contact_phone: "Private contact phone",
      });
      expect(created.status, created.data.error).toBe(201);
      made.push(created.data.id);
      if (role === "owner") shared = created.data;
      else authored = created.data;
    }
  }, 30000);

  // Eight identity batches now cover more than 100 routes. Preserve the real
  // 300-request/minute IP limit and allow its reset waits to finish. The old
  // three-minute deadline expired during valid rate-limit waits as routes grew.
  it("denies admin endpoints to non-admin roles and stale pre-upgrade tokens", async () => {
    const id = randomUUID();
    // Discover the live source contract; adding an admin route automatically
    // expands this HTTP matrix instead of silently leaving a stale allowlist.
    const endpoints = inventoryAdminRoutes();
    expect(endpoints.length).toBeGreaterThanOrEqual(36);
    expect(new Set(endpoints.map((e) => `${e.method} ${e.path}`)).size).toBe(
      endpoints.length,
    );
    const checks: {
      role: string;
      method: string;
      route: string;
      status: number;
    }[] = [];
    for (const role of [
      "",
      "owner",
      "manager",
      "finance",
      "a",
      "new",
      "club",
      "adminPassword",
    ]) {
      // The real retained IP budget must have room for a whole identity batch.
      // Do not reset buckets or change the server limit for this verification.
      await waitForSharedIPBudget({ api: endpoints.length, auth: 0, mfa: 0 });
      for (const endpoint of endpoints) {
        const path = endpoint.path
          .replace(/^\/api/, "")
          .replace(/:([A-Za-z_]+)/g, (_match, parameter) =>
            parameter === "queue" ? "cases" : id,
          );
        const result = await call(
          path,
          role,
          endpoint.method,
          endpoint.method === "GET" ? undefined : {},
        );
        expect(
          result.status,
          `${role || "anonymous"}: ${endpoint.method} ${path}`,
        ).toBe(role ? 403 : 401);
        checks.push({
          role: role || "anonymous",
          method: endpoint.method,
          route: endpoint.path,
          status: result.status,
        });
      }
    }
    await waitForSharedIPBudget({ api: 2, auth: 0, mfa: 0 });
    for (const path of ["/v1/admin", "/v1/admin/users"])
      expect((await call(path, "admin")).status).toBe(200);
    mkdirSync(".local", { recursive: true });
    writeFileSync(
      ".local/admin-role-matrix-cases.json",
      JSON.stringify(
        {
          verified_at: new Date().toISOString(),
          routes: endpoints.length,
          identities: 8,
          checks,
          positive_overview_access: true,
          source_sha256: Object.fromEntries(
            [
              ...new Set([
                ...endpoints.map((e) => e.file),
                "apps/api/src/auth.ts",
                "scripts/admin-route-inventory.ts",
                "tests/integration.test.ts",
              ]),
            ].map((file) => [
              file,
              createHash("sha256").update(readFileSync(file)).digest("hex"),
            ]),
          ),
          scope:
            "Actual local HTTP denial matrix for current literal admin routes; positive domain actions, parameter ownership and native/provider acceptance are separately tested.",
        },
        null,
        2,
      ) + "\n",
    );
    await waitForSharedIPBudget({ api: 160, auth: 0, mfa: 0 });
  }, 600000);

  it("allows owner/manager collaboration while isolating finance and other organisations", async () => {
    for (const role of ["owner", "manager"]) {
      const mine = (
        await call(
          `/v1/jobs?mine=1&q=${encodeURIComponent("Synthetic team role fixture")}`,
          role,
        )
      ).data;
      expect(mine.map((j: any) => j.id)).toEqual(
        expect.arrayContaining([shared.id, authored.id]),
      );
      expect(
        mine
          .filter((j: any) => [shared.id, authored.id].includes(j.id))
          .every((j: any) => j.is_owner),
      ).toBe(true);
    }
    expect((await call(`/v1/jobs/${authored.id}`, "owner")).data.is_owner).toBe(
      true,
    );
    expect(
      (await call(`/v1/jobs/${authored.id}`, "finance")).data.is_owner,
    ).toBe(false);
    for (const role of ["finance", "club", "a"]) {
      expect(
        (
          await call(`/v1/jobs/${shared.id}`, role, "PATCH", {
            venue: "Attempted private change",
          })
        ).status,
      ).toBe(403);
      expect((await call(`/v1/jobs/${shared.id}/quotes`, role)).status).toBe(
        403,
      );
      expect(
        (
          await call(`/v1/organisations/${org}/invite`, role, "POST", {
            email: "new@example.test",
            role: "manager",
          })
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await call(`/v1/jobs/${authored.id}`, "manager", "PATCH", {
          venue: "Updated synthetic club ground",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          `/v1/organisations/${org}/members/${ids.finance}`,
          "manager",
          "POST",
          { role: "remove" },
        )
      ).status,
    ).toBe(403);
    for (const role of ["owner", "manager", "finance", "a", "club"])
      for (const table of [
        "memberships",
        "jobs",
        "conversations",
        "messages",
      ]) {
        const r = await fetch(
          `${process.env.SUPABASE_URL}/rest/v1/${table}?select=*`,
          {
            headers: {
              apikey: process.env.SUPABASE_ANON_KEY!,
              Authorization: `Bearer ${tokens[role]}`,
            },
          },
        );
        expect(r.status, `${role}: direct ${table}`).toBe(403);
        expect((await r.json()).code).toBe("42501");
      }
  });

  it("shares team threads, keeps candidates isolated, and moderates manager messages through admin", async () => {
    candidateA = (
      await call(`/v1/jobs/${shared.id}/quotes`, "a", "POST", { amount: 17000 })
    ).data;
    candidateB = (
      await call(`/v1/jobs/${shared.id}/quotes`, "b", "POST", { amount: 18000 })
    ).data;
    const quoteEvent = await one(
      pool,
      "select recipient_ids from private.outbox where resource_id=$1 and event_type='quote.submitted' order by created_at desc limit 1",
      [shared.id],
    );
    expect(quoteEvent.recipient_ids).toEqual(
      expect.arrayContaining([ids.owner, ids.manager]),
    );
    expect(quoteEvent.recipient_ids).not.toContain(ids.finance);
    expect(candidateA.id).toBeTruthy();
    expect(candidateB.id).toBeTruthy();
    threadA = (
      await call(`/v1/jobs/${shared.id}/conversation`, "manager", "POST", {
        candidate_id: candidateA.id,
      })
    ).data.id;
    threadB = (
      await call(`/v1/jobs/${shared.id}/conversation`, "owner", "POST", {
        candidate_id: candidateB.id,
      })
    ).data.id;
    expect(threadA).toBeTruthy();
    expect(threadB).toBeTruthy();
    for (const role of ["owner", "manager"]) {
      expect(
        (await call("/v1/conversations", role)).data.map((c: any) => c.id),
      ).toEqual(expect.arrayContaining([threadA, threadB]));
      expect(
        (await call(`/v1/conversations/${threadA}/messages`, role)).status,
      ).toBe(200);
    }
    for (const role of ["finance", "club", "b"])
      expect(
        (await call(`/v1/conversations/${threadA}/messages`, role)).status,
      ).toBe(404);
    expect(
      (await call(`/v1/conversations/${threadB}/messages`, "a")).status,
    ).toBe(404);
    expect(
      (await call(`/v1/conversations/${threadA}/read`, "manager", "POST", {}))
        .status,
    ).toBe(200);
    expect(
      (
        await call(
          `/v1/conversations/${threadA}/preferences`,
          "manager",
          "PATCH",
          { email_muted: false },
        )
      ).status,
    ).toBe(200);
    const sent = await call(
      `/v1/conversations/${threadA}/messages`,
      "manager",
      "POST",
      {
        body: "Synthetic manager message for moderation",
        client_message_id: randomUUID(),
      },
    );
    expect(sent.status).toBe(201);
    expect(sent.data.status).toBe("pending");
    expect(
      (await call(`/v1/conversations/${threadA}/messages`, "a")).data.messages,
    ).toHaveLength(0);
    expect(
      (
        await call(`/v1/admin/messages/${sent.data.id}`, "admin", "POST", {
          approve: true,
        })
      ).status,
    ).toBe(200);
    const received = (await call(`/v1/conversations/${threadA}/messages`, "a"))
      .data.messages;
    expect(received[0].body).toBe("Synthetic manager message for moderation");
    expect(received[0].author).toBe("Requester");
    const event = await one(
      pool,
      "select recipient_ids from private.outbox where resource_id=$1 and event_type='message.fixture_released' order by created_at desc limit 1",
      [threadA],
    );
    expect(event.recipient_ids.sort()).toEqual([ids.owner, ids.a].sort());
  });

  it("revokes authored-job and chat privileges on demotion/removal, including queued email and later candidacy", async () => {
    // A committed delivery held in sending state prevents the background worker
    // racing the deterministic revoke-before-SMTP check.
    const eventId = randomUUID(),
      noteId = randomUUID(),
      deliveryId = randomUUID(),
      claim = randomUUID();
    const released = await one(
      pool,
      "select m.id message_id,c.lifecycle_version from public.messages m join public.conversations c on c.id=m.conversation_id where c.id=$1 and m.status='released' order by m.created_at desc,m.id desc limit 1",
      [threadA],
    );
    expect(released).toBeTruthy();
    await transaction(async (db) => {
      await db.query(
        "insert into private.outbox(id,event_type,resource_type,resource_id,recipient_ids,metadata,processed_at) values($1,'message.fixture_released','conversation',$2,$3,$4,now())",
        [eventId, threadA, [ids.manager], released],
      );
      await db.query(
        "insert into public.notifications(id,user_id,event_id,category,title,body,href) values($1,$2,$3,'MESSAGE','Synthetic role check','Synthetic message notification',$4)",
        [noteId, ids.manager, eventId, `/messages?thread=${threadA}`],
      );
      await db.query(
        "insert into private.deliveries(id,notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at) values($1,$2,$3,'email','sending',1,$4,now(),now()+interval '60 seconds')",
        [deliveryId, noteId, ids.manager, claim],
      );
    });
    const eligibility = {
      event_id: eventId,
      user_id: ids.manager,
      email: emails.manager,
      category: "MESSAGE",
      account_state: "active",
      is_admin: false,
    };
    // Prove the event is eligible before revocation, so malformed metadata
    // cannot make a membership-denial assertion pass for the wrong reason.
    for (const channel of ["email", "push"] as const)
      expect(await canReceive(pool, eligibility, channel)).toBe(true);
    expect((await memberRole("finance")).status).toBe(200);
    for (const channel of ["email", "push"] as const)
      expect(await canReceive(pool, eligibility, channel)).toBe(false);
    expect(
      (
        await call(`/v1/jobs/${authored.id}`, "manager", "PATCH", {
          venue: "Forbidden former poster edit",
        })
      ).status,
    ).toBe(403);
    expect(
      (await call(`/v1/jobs/${authored.id}`, "manager")).data.is_owner,
    ).toBe(false);
    expect(
      (await call("/v1/jobs?mine=1", "manager")).data.some(
        (j: any) => j.id === authored.id,
      ),
    ).toBe(false);
    for (const [tail, method, body] of [
      ["messages", "GET", undefined],
      [
        "messages",
        "POST",
        {
          body: "Is equipment available at the venue?",
          client_message_id: randomUUID(),
        },
      ],
      ["read", "POST", {}],
      ["preferences", "PATCH", { email_muted: true }],
    ] as const)
      expect(
        (
          await call(
            `/v1/conversations/${threadA}/${tail}`,
            "manager",
            method,
            body,
          )
        ).status,
      ).toBe(404);
    expect(
      (await call("/v1/conversations", "manager")).data.some(
        (c: any) => c.id === threadA,
      ),
    ).toBe(false);
    const smtp = vi.fn(async () => ({ messageId: "must-not-send" }));
    await deliverClaimedEmail(
      { id: deliveryId, claim_token: claim, attempts: 1 },
      smtp,
    );
    expect(smtp).not.toHaveBeenCalled();
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          deliveryId,
        ])
      ).status,
    ).toBe("suppressed");
    // A previously verified candidate record must not convert old staff read
    // state into access to a different candidate's conversation.
    await pool.query(
      "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,16000,'Synthetic later candidate',1)",
      [shared.id, ids.manager],
    );
    expect(
      (await call(`/v1/conversations/${threadA}/messages`, "manager")).status,
    ).toBe(404);
    const own = await call(
      `/v1/jobs/${shared.id}/conversation`,
      "manager",
      "POST",
      {},
    );
    expect(own.status).toBe(200);
    expect(own.data.id).not.toBe(threadA);
    expect(
      (await call(`/v1/conversations/${own.data.id}/messages`, "manager"))
        .status,
    ).toBe(200);
    const delayed = await transaction(async (db) => {
      await emit(
        db,
        "message.fixture_released",
        "conversation",
        threadA,
        ids.a,
        [ids.manager],
        released,
      );
      return one(
        db,
        "select id from private.outbox where resource_id=$1 order by created_at desc,id desc limit 1",
        [threadA],
      );
    });
    expect(delayed.id).toBeTruthy();
    for (let i = 0; i < 20; i++) {
      await processEvents();
      if (
        (
          await one(
            pool,
            "select processed_at from private.outbox where id=$1",
            [delayed.id],
          )
        ).processed_at
      )
        break;
    }
    expect(
      (
        await one(pool, "select processed_at from private.outbox where id=$1", [
          delayed.id,
        ])
      ).processed_at,
    ).toBeTruthy();
    expect(
      await one(
        pool,
        "select id from public.notifications where event_id=$1 and user_id=$2",
        [delayed.id, ids.manager],
      ),
    ).toBeUndefined();
    expect((await memberRole("remove")).status).toBe(200);
    expect(
      (await call(`/v1/jobs/${authored.id}/quotes`, "manager")).status,
    ).toBe(403);
    expect(
      (
        await call(`/v1/jobs/${authored.id}`, "owner", "PATCH", {
          venue: "Owner retained management",
        })
      ).status,
    ).toBe(200);
  });

  it("requires current organisation permissions and explicit versioned payer consent", async () => {
    const j = await one(pool, "select * from public.jobs where id=$1", [
      authored.id,
    ]);
    const payload = { payer_id: ids.finance, job_version: j.version };
    for (const who of ["finance", "manager", "club", "a", "admin"])
      expect(
        (await call(`/v1/jobs/${j.id}/payer-requests`, who, "POST", payload))
          .status,
      ).toBe(403);
    expect(
      (
        await call(`/v1/jobs/${j.id}/payer-requests`, "owner", "POST", {
          ...payload,
          payer_id: ids.club,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`/v1/jobs/${j.id}/payer-requests`, "owner", "POST", {
          ...payload,
          job_version: j.version + 1,
        })
      ).status,
    ).toBe(409);
    const proposed = await call(
      `/v1/jobs/${j.id}/payer-requests`,
      "owner",
      "POST",
      payload,
    );
    expect(proposed.status, proposed.data.error).toBe(201);
    const id = proposed.data.id;
    expect(
      (await call(`/v1/jobs/${j.id}/payer-requests`, "owner", "POST", payload))
        .data.id,
    ).toBe(id);
    expect(
      (await one(pool, "select payer_id from public.jobs where id=$1", [j.id]))
        ?.payer_id,
    ).toBe(j.payer_id);
    for (const who of ["owner", "club", "a", "manager"])
      expect(
        (
          await call(`/v1/payer-requests/${id}/respond`, who, "POST", {
            accept: true,
            job_version: j.version,
          })
        ).status,
      ).toBe(404);
    expect(
      (
        await call(`/v1/payer-requests/${id}/respond`, "finance", "POST", {
          accept: true,
          job_version: j.version + 1,
        })
      ).status,
    ).toBe(409);
    const inbox = (await call("/v1/payer-requests", "finance")).data.find(
      (r: any) => r.id === id,
    );
    expect(inbox.can_respond).toBe(true);
    expect(JSON.stringify(inbox)).not.toContain("Private contact phone");
    for (let i = 0; i < 2; i++)
      expect(
        (
          await call(`/v1/payer-requests/${id}/respond`, "finance", "POST", {
            accept: false,
            job_version: j.version,
          })
        ).status,
      ).toBe(200);
    expect(
      (
        await call(`/v1/payer-requests/${id}/respond`, "finance", "POST", {
          accept: false,
          job_version: j.version + 1,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/v1/payer-requests/${id}/respond`, "finance", "POST", {
          accept: true,
          job_version: j.version,
        })
      ).status,
    ).toBe(409);
    expect(
      (await one(pool, "select payer_id from public.jobs where id=$1", [j.id]))
        ?.payer_id,
    ).toBe(j.payer_id);
    const accepted = await call(
      `/v1/jobs/${j.id}/payer-requests`,
      "owner",
      "POST",
      payload,
    );
    for (let i = 0; i < 2; i++)
      expect(
        (
          await call(
            `/v1/payer-requests/${accepted.data.id}/respond`,
            "finance",
            "POST",
            { accept: true, job_version: j.version },
          )
        ).status,
      ).toBe(200);
    expect(
      await payerReady(
        pool,
        await one(pool, "select * from public.jobs where id=$1", [j.id]),
      ),
    ).toBe(true);
    expect(
      (
        await call(`/v1/jobs/${j.id}`, "owner", "PATCH", {
          venue: "Changed fixture requires fresh consent",
        })
      ).status,
    ).toBe(200);
    expect(
      await payerReady(
        pool,
        await one(pool, "select * from public.jobs where id=$1", [j.id]),
      ),
    ).toBe(false);
    expect(
      (
        await call(
          `/v1/payer-requests/${accepted.data.id}/cancel`,
          "owner",
          "POST",
          {},
        )
      ).status,
    ).toBe(409);
    expect(mobileNotificationRoute("/payment-requests")).toBe(
      "/payment-requests",
    );
  });

  it("expires and revokes payer prompts before delayed notification delivery", async () => {
    const j = await one(pool, "select * from public.jobs where id=$1", [
      authored.id,
    ]);
    const propose = async () => {
      const r = await call(`/v1/jobs/${j.id}/payer-requests`, "owner", "POST", {
        payer_id: ids.finance,
        job_version: j.version,
      });
      expect(r.status, r.data.error).toBe(201);
      return r.data.id;
    };
    const eventFor = async (id: string) =>
      one(
        pool,
        "select * from private.outbox where event_type='organisation.payer_requested' and metadata->>'request_id'=$1",
        [id],
      );
    const id = await propose();
    const event = await eventFor(id);
    expect(
      (await payerNotificationContext(pool, event, ids.finance))?.href,
    ).toBe("/payment-requests");
    expect(await payerNotificationContext(pool, event, ids.club)).toBeNull();
    expect(
      await payerNotificationContext(pool, event, temporaryAdminId),
    ).toBeNull();
    await processEvents();
    const delivery = await one(
      pool,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.user_id=$2 and d.channel='email'",
      [event.id, ids.finance],
    );
    expect(delivery).toBeTruthy();
    const claim = randomUUID();
    await pool.query(
      "update private.deliveries set status='sending',attempts=1,claim_token=$2,claimed_at=now(),lease_expires_at=now()+interval '60 seconds' where id=$1",
      [delivery.id, claim],
    );
    await pool.query(
      "update private.payer_requests set created_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' where id=$1",
      [id],
    );
    expect(
      (
        await call(`/v1/payer-requests/${id}/respond`, "finance", "POST", {
          accept: true,
          job_version: j.version,
        })
      ).status,
    ).toBe(409);
    expect(await payerNotificationContext(pool, event, ids.finance)).toBeNull();
    const smtp = vi.fn(async () => ({
      messageId: "must-not-send-expired-prompt",
    }));
    await deliverClaimedEmail(
      { id: delivery.id, claim_token: claim, attempts: 1 },
      smtp,
    );
    expect(smtp).not.toHaveBeenCalled();
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          delivery.id,
        ])
      )?.status,
    ).toBe("suppressed");
    await expirePayerRequests();
    expect(
      (
        await one(
          pool,
          "select status from private.payer_requests where id=$1",
          [id],
        )
      )?.status,
    ).toBe("expired");
    const cancel = await propose();
    expect(
      (await call(`/v1/payer-requests/${cancel}/cancel`, "finance", "POST", {}))
        .status,
    ).toBe(403);
    for (let i = 0; i < 2; i++)
      expect(
        (await call(`/v1/payer-requests/${cancel}/cancel`, "owner", "POST", {}))
          .status,
      ).toBe(200);
    expect(
      await payerNotificationContext(pool, await eventFor(cancel), ids.finance),
    ).toBeNull();
    const revoked = await propose();
    await pool.query(
      "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
      [org, ids.owner],
    );
    try {
      expect(
        (
          await call(
            `/v1/payer-requests/${revoked}/respond`,
            "finance",
            "POST",
            { accept: true, job_version: j.version },
          )
        ).status,
      ).toBe(409);
      expect(
        await payerNotificationContext(
          pool,
          await eventFor(revoked),
          ids.finance,
        ),
      ).toBeNull();
      await expirePayerRequests();
      expect(
        (
          await one(
            pool,
            "select status from private.payer_requests where id=$1",
            [revoked],
          )
        )?.status,
      ).toBe("cancelled");
    } finally {
      await pool.query(
        "update public.memberships set role='owner' where organisation_id=$1 and user_id=$2",
        [org, ids.owner],
      );
    }
    await processEvents();
    // Every terminal event retains one inbox/email row per currently eligible recipient.
    const duplicates = await rows(
      pool,
      "select n.event_id,n.user_id,count(*) from public.notifications n join private.outbox e on e.id=n.event_id where e.resource_id=$1 group by n.event_id,n.user_id having count(*)>1",
      [j.id],
    );
    expect(duplicates).toEqual([]);
  });

  it("serializes payer removal against quote selection without orphaning a new payment obligation", async () => {
    const j = await one(pool, "select * from public.jobs where id=$1", [
      authored.id,
    ]);
    const p = await call(`/v1/jobs/${j.id}/payer-requests`, "owner", "POST", {
      payer_id: ids.finance,
      job_version: j.version,
    });
    expect(p.status, p.data.error).toBe(201);
    expect(
      (
        await call(
          `/v1/payer-requests/${p.data.id}/respond`,
          "finance",
          "POST",
          { accept: true, job_version: j.version },
        )
      ).status,
    ).toBe(200);
    const q = await call(`/v1/jobs/${j.id}/quotes`, "b", "POST", {
      amount: 17000,
    });
    expect(q.status, q.data.error).toBe(201);
    const [selected, removed] = await Promise.all([
      call(`/v1/quotes/${q.data.id}/select`, "owner", "POST", {
        version: q.data.version,
      }),
      call(`/v1/organisations/${org}/members/${ids.finance}`, "owner", "POST", {
        role: "remove",
      }),
    ]);
    expect([
      [200, 409],
      [409, 200],
    ]).toContainEqual([selected.status, removed.status]);
    const current = await one(
      pool,
      "select 1 from public.memberships where organisation_id=$1 and user_id=$2",
      [org, ids.finance],
    );
    const active = await rows(
      pool,
      "select id,payer_id from public.bookings where job_id=$1 and status='awaiting_payment'",
      [j.id],
    );
    if (selected.status === 200) {
      expect(current).toBeTruthy();
      expect(active).toHaveLength(1);
      expect(active[0].payer_id).toBe(ids.finance);
      // End this unpaid synthetic fixture so subsequent role checks stay independent.
      await pool.query(
        "update public.bookings set status='cancelled' where id=$1",
        [active[0].id],
      );
      await pool.query("update public.jobs set status='closed' where id=$1", [
        j.id,
      ]);
    } else {
      expect(current).toBeUndefined();
      expect(active).toHaveLength(0);
      expect(
        (await call("/v1/payer-requests", "finance")).data.some(
          (r: any) => r.id === p.data.id,
        ),
      ).toBe(false);
      expect(
        (
          await call(
            `/v1/payer-requests/${p.data.id}/respond`,
            "finance",
            "POST",
            { accept: true, job_version: j.version },
          )
        ).status,
      ).toBe(403);
      // Restore only the synthetic membership used by the following independent checks.
      await pool.query(
        "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'finance')",
        [org, ids.finance],
      );
    }
  });

  it("restricts assigned finance payment, booking visibility and completion authority independently", async () => {
    const proposed = await call(
      `/v1/jobs/${shared.id}/payer-requests`,
      "owner",
      "POST",
      {
        payer_id: ids.finance,
        job_version: shared.version,
      },
    );
    expect(proposed.status, proposed.data.error).toBe(201);
    expect(
      (
        await call(`/v1/quotes/${candidateA.id}/select`, "owner", "POST", {
          version: candidateA.version,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await one(pool, "select payer_id from public.jobs where id=$1", [
          shared.id,
        ])
      )?.payer_id,
    ).toBe(ids.owner);
    expect(
      (
        await call(
          `/v1/payer-requests/${proposed.data.id}/respond`,
          "finance",
          "POST",
          { accept: true, job_version: shared.version },
        )
      ).status,
    ).toBe(200);
    const selected = await call(
      `/v1/quotes/${candidateA.id}/select`,
      "owner",
      "POST",
      { version: candidateA.version },
    );
    expect(selected.status, selected.data.error).toBe(200);
    const id = selected.data.id;
    for (const role of ["owner", "finance", "a"]) {
      const before = await call(`/v1/bookings/${id}`, role);
      expect(before.status).toBe(200);
      expect(before.data.practitioner.name).toBe(
        "Identity available after payment",
      );
      expect(before.data.contact_phone).toBeUndefined();
    }
    for (const role of ["club", "manager", "b"])
      expect((await call(`/v1/bookings/${id}`, role)).status).toBe(403);
    for (const role of ["owner", "a", "admin"])
      expect(
        (await call(`/v1/bookings/${id}/pay`, role, "POST", { simulate: true }))
          .status,
      ).toBe(403);
    expect(
      (
        await call(`/v1/bookings/${id}/pay`, "finance", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(
          `/v1/organisations/${org}/members/${ids.finance}`,
          "owner",
          "POST",
          { role: "remove" },
        )
      ).status,
    ).toBe(409);
    const after = await call(`/v1/bookings/${id}`, "finance");
    expect(after.data.is_payer).toBe(true);
    expect(after.data.can_complete).toBe(false);
    expect(after.data.can_reschedule).toBe(false);
    expect(after.data.practitioner.name).not.toBe(
      "Identity available after payment",
    );
    expect(
      (await call(`/v1/bookings/${id}/complete`, "finance", "POST", {})).status,
    ).toBe(403);
    const bookingThread = await one(
      pool,
      "select id from public.conversations where booking_id=$1",
      [id],
    );
    expect(
      (await call(`/v1/conversations/${bookingThread.id}/messages`, "finance"))
        .status,
    ).toBe(404);
    expect(
      (await call(`/v1/conversations/${bookingThread.id}/messages`, "a"))
        .status,
    ).toBe(200);
    const c = await call(`/v1/bookings/${id}/cases`, "owner", "POST", {
      category: "dispute",
      description: "Synthetic audit cancellation, no real booking.",
    });
    expect(c.status).toBe(200);
    const caseRow = await one(
      pool,
      "select id from public.cases where booking_id=$1",
      [id],
    );
    expect(
      (
        await call(`/v1/admin/cases/${caseRow.id}`, "admin", "POST", {
          action: "cancel_refund",
          resolution: "Synthetic audit refund verified in local simulator.",
        })
      ).status,
    ).toBe(200);
    expect(
      await one(
        pool,
        "select payment_status,payout_status from public.bookings where id=$1",
        [id],
      ),
    ).toEqual({ payment_status: "refunded", payout_status: "not_eligible" });
    const payerLifecycle = await rows(
      pool,
      "select event_type,recipient_ids from private.outbox where resource_id=$1 and event_type=any($2::text[])",
      [
        id,
        [
          "booking.confirmed",
          "dispute.opened",
          "booking.cancelled",
          "refund.succeeded",
        ],
      ],
    );
    expect(payerLifecycle).toHaveLength(4);
    expect(
      payerLifecycle.every((e) => e.recipient_ids.includes(ids.finance)),
    ).toBe(true);
    expect(
      (
        await call(
          `/v1/organisations/${org}/members/${ids.finance}`,
          "owner",
          "POST",
          { role: "remove" },
        )
      ).status,
    ).toBe(200);
  });
  it("provides filtered admin job/booking/directory views and validates dates and pagination", async () => {
    const filtered = await call(
      `/v1/admin/jobs?q=${encodeURIComponent(authored.title)}&sport=Rugby&county=Dublin&type=fixture&status=open`,
      "admin",
    );
    expect(filtered.status, filtered.data.error).toBe(200);
    expect(filtered.data.total).toBe(1);
    expect(filtered.data.items[0].id).toBe(authored.id);
    expect(
      (
        await call(
          `/v1/admin/jobs?q=${encodeURIComponent(authored.title)}&county=Cork`,
          "admin",
        )
      ).data.total,
    ).toBe(0);
    expect(
      (
        await call(
          `/v1/admin/jobs?q=${encodeURIComponent(authored.title)}&page=2`,
          "admin",
        )
      ).data.items,
    ).toEqual([]);
    expect((await call("/v1/admin/jobs?q=%25", "admin")).data.total).toBe(0);
    for (const path of [
      "jobs?from=2026-02-30",
      "bookings?from=2027-01-02&to=2027-01-01",
      "jobs?page=0",
      "directory?page=1.5",
    ])
      expect((await call(`/v1/admin/${path}`, "admin")).status).toBe(400);
    const people = await call(
      `/v1/admin/directory?q=${encodeURIComponent(emails.finance)}&kind=organiser`,
      "admin",
    );
    expect(people.status, people.data.error).toBe(200);
    expect(people.data.items.map((p: any) => p.id)).toEqual([ids.finance]);
    const clubs = await call(
      `/v1/admin/directory?q=Synthetic%20role%20audit%20club&kind=organisation`,
      "admin",
    );
    expect(clubs.data.items.map((o: any) => o.id)).toEqual([org]);
    const history = await call(
      `/v1/admin/users/${ids.finance}/history?section=bookings`,
      "admin",
    );
    expect(history.status).toBe(200);
    expect(history.data.items.some((b: any) => b.title === shared.title)).toBe(
      true,
    );
    const bookings = await call(
      `/v1/admin/bookings?q=${encodeURIComponent(shared.title)}&status=cancelled`,
      "admin",
    );
    expect(bookings.status, bookings.data.error).toBe(200);
    expect(bookings.data.total).toBe(1);
    expect(bookings.data.items[0]).toMatchObject({
      fee: 17000,
      platform_fee: 1500,
      payment_status: "refunded",
    });
  });

  it("removes an inappropriate advert once, hides public detail, notifies parties and protects booked cover", async () => {
    const path = `/v1/admin/jobs/${authored.id}/remove`;
    expect(
      (await call(path, "admin", "POST", { reason: "short" })).status,
    ).toBe(400);
    const reason = "Synthetic moderation evidence; private internal detail.";
    const results = await Promise.all([
      call(path, "admin", "POST", { reason }),
      call(path, "admin", "POST", { reason }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect((await call(`/v1/jobs/${authored.id}`)).status).toBe(404);
    expect((await call(`/v1/jobs/${authored.id}`, "a")).status).toBe(404);
    expect(
      (await call(`/v1/jobs?q=${encodeURIComponent(authored.title)}`)).data,
    ).toEqual([]);
    expect(
      (await call(`/v1/jobs/${authored.id}`, "owner")).data.removal_reason,
    ).toBe(reason);
    expect(
      (
        await call(`/v1/jobs/${authored.id}`, "owner", "PATCH", {
          venue: "Attempt to restore removed advert",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/v1/jobs/${authored.id}/quotes`, "a", "POST", {
          amount: 16000,
        })
      ).status,
    ).toBe(409);
    const es = await rows(
      pool,
      "select recipient_ids,metadata from private.outbox where resource_id=$1 and event_type='job.removed_by_admin'",
      [authored.id],
    );
    expect(es).toHaveLength(1);
    expect([...es[0].recipient_ids].sort()).toEqual([ids.owner, ids.b].sort());
    expect(JSON.stringify(es[0])).not.toContain(reason);
    expect(
      await rows(
        pool,
        "select id from private.audit where resource_id=$1 and event='job.removed_by_admin'",
        [authored.id],
      ),
    ).toHaveLength(1);
    const existing = await one(
      pool,
      "select job_id from public.bookings where status='confirmed' order by created_at limit 1",
    );
    expect(existing).toBeTruthy();
    expect(
      (
        await call(
          `/v1/admin/jobs/${existing.job_id}/remove`,
          "admin",
          "POST",
          { reason },
        )
      ).status,
    ).toBe(409);
  });

  it("reconciles overview totals to the ledger and exports safe audited CSV without inventing processing fees", async () => {
    const title = '=HYPERLINK("https://example.test","Synthetic CSV")';
    await pool.query("update public.jobs set title=$2 where id=$1", [
      shared.id,
      title,
    ]);
    const overview = await call("/v1/admin/overview", "admin");
    expect(overview.status, overview.data.error).toBe(200);
    expect(overview.data.processing_fees_minor).toBeNull();
    expect(overview.data.currency).toBe("EUR");
    expect(overview.data.counts.practitioners).toBe(
      (
        await one(
          pool,
          "select count(*)::int n from public.profiles where is_practitioner",
        )
      ).n,
    );
    const expected = await rows(
      pool,
      "select provider,coalesce(sum(amount) filter(where kind='fixture'),0)::text booking_gross_minor,coalesce(sum(amount) filter(where kind='refund'),0)::text refunds_minor from public.payments where status='paid' group by provider order by provider",
    );
    expect(
      overview.data.finance.map((f: any) => ({
        provider: f.provider,
        booking_gross_minor: f.booking_gross_minor,
        refunds_minor: f.refunds_minor,
      })),
    ).toEqual(expected);
    const response = await fetch(
      "http://127.0.0.1:4100/api/v1/admin/finance/export",
      { headers: { Authorization: `Bearer ${tokens.admin}` } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/csv");
    expect(response.headers.get("content-disposition")).toContain("attachment");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const csv = await response.text();
    expect(csv).toContain('"amount_minor"');
    expect(csv).toContain(
      '"\'=HYPERLINK(""https://example.test"",""Synthetic CSV"")"',
    );
    expect(csv).toContain('"refund"');
    expect(csv).not.toContain("Private contact phone");
    const entry = await one(
      pool,
      "select detail from private.audit where actor_id=$1 and event='finance.exported' order by created_at desc limit 1",
      [ids.admin],
    );
    expect(entry.detail.rows).toBeGreaterThan(0);
  });
});

describe("Administrator MFA boundary", () => {
  it("rejects the stale pre-MFA token after session upgrade, including direct profile reads", async () => {
    const me = await call("/v1/me", "adminPassword");
    expect(me.status).toBe(200);
    expect(me.data.admin_mfa_required).toBe(true);
    expect((await call("/v1/admin", "adminPassword")).status).toBe(403);
    expect((await call("/v1/admin/users", "adminPassword")).status).toBe(403);
    expect(
      (
        await call(
          `/v1/admin/users/${ids.new}/status`,
          "adminPassword",
          "POST",
          { suspended: true, reason: "This should not execute" },
        )
      ).status,
    ).toBe(403);
    expect(await directRead("profiles", "adminPassword")).toEqual([]);
    expect(await directRead("notifications", "adminPassword")).toEqual([]);
    expect((await call("/v1/admin", "admin")).status).toBe(200);
    expect(await directRead("profiles", "admin")).toEqual([{ id: ids.admin }]);
  });
  it("keeps privileged job and credential projections behind MFA", async () => {
    const j = await createJob(192);
    await pool.query(
      "update public.jobs set owner_id=$2,payer_id=$2,organisation_id=null where id=$1",
      [j.id, ids.admin],
    );
    const weak = await call(`/v1/jobs/${j.id}`, "adminPassword");
    const strong = await call(`/v1/jobs/${j.id}`, "admin");
    expect(weak.data.is_owner).toBe(false);
    expect(strong.data.is_owner).toBe(true);
    await pool.query("update public.jobs set status='draft' where id=$1", [
      j.id,
    ]);
    expect((await call(`/v1/jobs/${j.id}`, "adminPassword")).status).toBe(404);
    expect((await call(`/v1/jobs/${j.id}`, "admin")).status).toBe(200);
    const credential = await one(
      pool,
      "select id from public.credentials where user_id=$1 limit 1",
      [ids.a],
    );
    expect(
      (await call(`/v1/credentials/${credential.id}/document`, "adminPassword"))
        .status,
    ).toBe(403);
  });
  it("rejects invalid codes, cross-account factors and unverified factor cancellation misuse", async () => {
    expect((await call("/auth/mfa", "a")).status).toBe(403);
    expect(
      (
        await call("/auth/mfa/verify", "adminPassword", "POST", {
          factor_id: randomUUID(),
          code: "000000",
        })
      ).status,
    ).toBe(404);
    const acceptedWindow = [-1, 0, 1].map((step) =>
      totp(adminFactorSecret, Date.now() + step * 30000),
    );
    let wrongCode = "000000";
    while (acceptedWindow.includes(wrongCode))
      wrongCode = String(Number(wrongCode) + 1).padStart(6, "0");
    expect(
      (
        await call("/auth/mfa/verify", "adminPassword", "POST", {
          factor_id: adminFactorId,
          code: wrongCode,
        })
      ).status,
    ).toBe(400);
    const other = createAuthClient();
    await other.auth.signInWithPassword({
      email: "physio@example.test",
      password: localDemoPassword(),
    });
    const otherFactor = await other.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: `Ownership check ${randomUUID()}`,
    });
    expect(otherFactor.error).toBeNull();
    try {
      expect(
        (
          await call("/auth/mfa/verify", "adminPassword", "POST", {
            factor_id: otherFactor.data!.id,
            code: wrongCode,
          })
        ).status,
      ).toBe(404);
    } finally {
      await other.auth.mfa.unenroll({ factorId: otherFactor.data!.id });
    }
    // Invalid shape is also rejected before contacting Auth.
    expect(
      (
        await call("/auth/mfa/verify", "adminPassword", "POST", {
          factor_id: adminFactorId,
          code: "invalid",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(
          `/auth/mfa/factors/${adminFactorId}/cancel`,
          "admin",
          "POST",
          {},
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await call("/auth/mfa/enroll", "adminPassword", "POST", {
          name: "Untrusted replacement",
        })
      ).status,
    ).toBe(403);
    const status = await call("/auth/mfa", "admin");
    expect(status.data.verified).toBe(true);
    expect(JSON.stringify(status.data)).not.toContain("secret");
    const note = await one(
      pool,
      "select metadata from private.outbox where resource_id=$1 and event_type='auth.mfa_changed'",
      [ids.admin],
    );
    expect(note.metadata).toEqual({ change: "enrolled" });
  });
  it("revokes privileged access immediately when the verified factor is removed", async () => {
    const removed = await authAdmin.auth.admin.mfa.deleteFactor({
      userId: ids.admin,
      id: adminFactorId,
    });
    expect(removed.error).toBeNull();
    expect((await call("/v1/admin", "admin")).status).toBeGreaterThanOrEqual(
      400,
    );
    expect(await directRead("profiles", "admin")).toEqual([]);
    const removal = await one(
      pool,
      "select metadata from private.outbox where resource_id=$1 and event_type='auth.mfa_changed' and metadata->>'change'='removed'",
      [ids.admin],
    );
    expect(removal.metadata).toEqual({ change: "removed" });
  });
});

describe("Local database isolation", () => {
  it("rejects an unmarked database before executing a requested write", async () => {
    const database = `pitchside_identity_qa_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`create database ${database}`);
    const target = new URL(process.env.DATABASE_URL!);
    target.pathname = `/${database}`;
    const isolated = new pg.Pool({
      connectionString: target.toString(),
      onConnect: (client) => assertProjectDatabase(client),
    });
    const inspection = new pg.Client({ connectionString: target.toString() });
    try {
      await expect(
        isolated.query("create table public.must_not_be_created(id integer)"),
      ).rejects.toMatchObject({ code: "WRONG_PROJECT_DATABASE" });
      await inspection.connect();
      expect(
        (
          await inspection.query(
            "select to_regclass('public.must_not_be_created') as id",
          )
        ).rows[0].id,
      ).toBeNull();
    } finally {
      await isolated.end();
      await inspection.end();
      await pool.query(`drop database ${database}`);
    }
  });
});

describe("Ongoing-role recruitment lifecycle", () => {
  let nextDay = 160;
  const application = {
    rates: "€60 per hour",
    availability: "Synthetic weekend availability",
    message: "Private synthetic application",
    consent: true,
  };
  async function role() {
    const j = await createJob(nextDay++, "seasonal");
    expect(
      (
        await call(`/v1/jobs/${j.id}/advert-payment`, "club", "POST", {
          simulate: true,
        })
      ).status,
    ).toBe(200);
    return j;
  }
  async function apply(id: string, who = "a") {
    const r = await call(`/v1/jobs/${id}/apply`, who, "POST", application);
    expect(r.status, r.data.error).toBe(200);
    return r.data;
  }
  it("enforces the deadline before expiry scheduling, including edits to an existing application", async () => {
    const j = await role();
    await apply(j.id);
    await pool.query(
      "update public.jobs set application_deadline=clock_timestamp()-interval '1 second' where id=$1",
      [j.id],
    );
    for (const who of ["a", "b"])
      expect(
        (await call(`/v1/jobs/${j.id}/apply`, who, "POST", application)).status,
      ).toBe(409);
    expect(
      (await one(
        pool,
        "select count(*)::int n from public.applications where job_id=$1",
        [j.id],
      ))!.n,
    ).toBe(1);
  });
  it("preserves the shortlist on edits and makes withdrawal final, private and idempotent", async () => {
    const j = await role(),
      a = await apply(j.id);
    expect(
      (
        await call(`/v1/applications/${a.id}/status`, "b", "POST", {
          status: "withdrawn",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`/v1/applications/${a.id}/status`, "club", "POST", {
          status: "shortlisted",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(`/v1/jobs/${j.id}/apply`, "a", "POST", {
          ...application,
          rates: "€65 per hour",
        })
      ).data.status,
    ).toBe("shortlisted");
    const withdrawn = await Promise.all(
      [1, 2].map(() =>
        call(`/v1/applications/${a.id}/status`, "a", "POST", {
          status: "withdrawn",
        }),
      ),
    );
    expect(withdrawn.map((r) => r.status)).toEqual([200, 200]);
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='application.withdrawn'",
        [j.id],
      ),
    ).toHaveLength(1);
    expect(
      (
        await call(`/v1/applications/${a.id}/status`, "club", "POST", {
          status: "shortlisted",
        })
      ).status,
    ).toBe(409);
    expect(
      (await call(`/v1/jobs/${j.id}/apply`, "a", "POST", application)).status,
    ).toBe(409);
    expect((await call(`/v1/jobs/${j.id}/applications`, "b")).status).toBe(403);
  });
  it("marks a paid advert filled once, preserves application outcomes, and creates no booking or wage payment", async () => {
    const unpaid = await createJob(nextDay++, "yearly");
    expect(
      (await call(`/v1/jobs/${unpaid.id}/fill`, "club", "POST", {})).status,
    ).toBe(409);
    const j = await role(),
      a = await apply(j.id),
      b = await apply(j.id, "b");
    for (const who of ["a", "b"])
      expect(
        (await call(`/v1/jobs/${j.id}/fill`, who, "POST", {})).status,
      ).toBe(403);
    expect(
      (
        await call(
          `/v1/jobs/${(await createJob(nextDay++)).id}/fill`,
          "club",
          "POST",
          {},
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`/v1/applications/${b.id}/status`, "b", "POST", {
          status: "withdrawn",
        })
      ).status,
    ).toBe(200);
    const filled = await Promise.all(
      [1, 2].map(() => call(`/v1/jobs/${j.id}/fill`, "club", "POST", {})),
    );
    expect(filled.map((r) => r.status)).toEqual([200, 200]);
    const es = await rows(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='advert.filled'",
      [j.id],
    );
    expect(es).toHaveLength(1);
    expect(es[0].recipient_ids.sort()).toEqual([ids.club, ids.a].sort());
    expect(
      (await one(pool, "select status from public.applications where id=$1", [
        a.id,
      ]))!.status,
    ).toBe("submitted");
    expect(
      (await call(`/v1/jobs/${j.id}/apply`, "a", "POST", application)).status,
    ).toBe(409);
    expect(
      (
        await call(`/v1/applications/${a.id}/status`, "club", "POST", {
          status: "unsuccessful",
        })
      ).status,
    ).toBe(409);
    expect(
      await rows(pool, "select id from public.bookings where job_id=$1", [
        j.id,
      ]),
    ).toHaveLength(0);
    expect(
      (
        await rows(pool, "select kind from public.payments where job_id=$1", [
          j.id,
        ])
      ).map((p) => p.kind),
    ).toEqual(["advert"]);
    expect(
      (await call(`/v1/jobs?q=${encodeURIComponent(j.title)}`)).data.some(
        (x: any) => x.id === j.id,
      ),
    ).toBe(false);
  });
  it("serializes filling against a new application so accepted applicants receive the filled update", async () => {
    const j = await role();
    const [filled, applied] = await Promise.all([
      call(`/v1/jobs/${j.id}/fill`, "club", "POST", {}),
      call(`/v1/jobs/${j.id}/apply`, "a", "POST", application),
    ]);
    expect(filled.status).toBe(200);
    expect([200, 409]).toContain(applied.status);
    const e = await one(
      pool,
      "select recipient_ids from private.outbox where resource_id=$1 and event_type='advert.filled'",
      [j.id],
    );
    if (applied.status === 200) expect(e!.recipient_ids).toContain(ids.a);
    else expect(e!.recipient_ids).not.toContain(ids.a);
  });
  it("expires once, notifies active applicants, and preserves private expired-role history", async () => {
    const j = await role();
    await apply(j.id);
    const b = await apply(j.id, "b");
    expect(
      (
        await call(`/v1/applications/${b.id}/status`, "b", "POST", {
          status: "withdrawn",
        })
      ).status,
    ).toBe(200);
    await transaction(async (db) => {
      await db.query(
        "update public.jobs set application_deadline=clock_timestamp()-interval '1 second' where id=$1",
        [j.id],
      );
      await expireOpportunities(db, j.id);
      await expireOpportunities(db, j.id);
    });
    const es = await rows(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='advert.expired'",
      [j.id],
    );
    expect(es).toHaveLength(1);
    expect(es[0].recipient_ids.sort()).toEqual([ids.club, ids.a].sort());
    expect((await call(`/v1/jobs/${j.id}`)).status).toBe(404);
    const detail = await call(`/v1/jobs/${j.id}`, "a");
    expect(detail.status).toBe(200);
    expect(detail.data.my_application.practitioner_id).toBe(ids.a);
    expect(detail.data.contact_phone).toBeUndefined();
    expect((await call(`/v1/jobs/${j.id}`, "new")).status).not.toBe(200);
    expect(
      (await call(`/v1/jobs/${j.id}/fill`, "club", "POST", {})).status,
    ).toBe(200);
  });
  it("paginates only the signed-in applicant's history and hides removed-advert links", async () => {
    const seeded = await rows(
      pool,
      `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status,cover_type)
      select $1,$1,'Synthetic applicant history '||g,'Rugby','Dublin','Synthetic ground',now()+interval '180 days',now()+interval '181 days',now()+interval '180 days','closed','yearly' from generate_series(1,26) g returning id`,
      [ids.club],
    );
    made.push(...seeded.map((j) => j.id));
    for (const j of seeded)
      await pool.query(
        "insert into public.applications(job_id,practitioner_id,rates,availability) values($1,$2,'Synthetic rate','Synthetic availability')",
        [j.id, ids.a],
      );
    await pool.query(
      "update public.jobs set removed_at=now(),removed_by=$2,removal_reason='Synthetic moderation' where id=$1",
      [seeded[0].id, temporaryAdminId],
    );
    const page = (await call("/v1/applications", "a")).data;
    expect(page.items).toHaveLength(25);
    expect(page.has_more).toBe(true);
    expect(page.items.every((a: any) => a.practitioner_id === ids.a)).toBe(
      true,
    );
    const second = (await call("/v1/applications?offset=25", "a")).data;
    expect(second.items.length).toBeGreaterThan(0);
    expect(
      second.items.some((a: any) => page.items.some((b: any) => b.id === a.id)),
    ).toBe(false);
    const hidden = [...page.items, ...second.items].find(
      (a: any) => a.job_id === seeded[0].id,
    );
    expect(hidden.can_open).toBe(false);
    expect(
      (await call("/v1/applications", "b")).data.items.every(
        (a: any) => a.practitioner_id === ids.b,
      ),
    ).toBe(true);
    expect((await call("/v1/applications")).status).toBe(401);
    expect((await call("/v1/applications?offset=-1", "a")).status).toBe(400);
    expect(mobileNotificationRoute("/applications")).toBe("/applications");
  });
});
