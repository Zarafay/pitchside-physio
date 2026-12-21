import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { submitContact } from "../apps/api/src/public-contact.ts";
import {
  requestGuestChallenge,
  verifyGuestChallenge,
  guestVerificationCode,
  readGuestSupport,
  closeGuestAccess,
} from "../apps/api/src/guest-support-access.ts";
import {
  replyAsGuest,
  replyAsStaff,
  updateGuestPreferences,
  readGuestMessages,
  guestMessageContext,
} from "../apps/api/src/guest-support-messages.ts";
import {
  changeSupportCase,
  supportCaseContext,
} from "../apps/api/src/support-cases.ts";
import {
  deliverGuestUpdate,
  claimGuestUpdate,
  reconcileGuestUpdate,
  guestUpdateContext,
} from "../apps/api/src/guest-support-updates.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { EmailTransportError } from "../apps/api/src/email-transport.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
let f: RefundFixture;
const refs: string[] = [],
  keys: string[] = [],
  captures = new Set<string>();
const runtime = runtimePool();
const token = () => randomBytes(32).toString("hex");
const budget = (scope: string, value: string) =>
  keys.push(rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, value));
const admin = () => ({ ...f.people.admin, mfa_verified: true });
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  const ds = await rows(
    pool,
    `select d.smtp_message_id,d.smtp_recipient,d.smtp_content_hash from private.guest_support_deliveries d where case_id=any($1::uuid[]) union all select q.smtp_message_id,c.email,q.smtp_content_hash from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id where c.id=any($1::uuid[])`,
    [refs],
  );
  for (const d of ds)
    if (d.smtp_message_id) {
      const e = await findLocalCapture(d);
      if (e.outcome === "matched") captures.add(e.capture_id);
    }
  const ms = await rows(
    pool,
    "select id from private.guest_support_messages where case_id=any($1::uuid[])",
    [refs],
  );
  await cleanupRefundFixture(f, {
    resources: [...refs, ...ms.map((m) => m.id)],
  });
  await pool.query(
    "delete from private.support_contacts where id=any($1::uuid[])",
    [refs],
  );
  await pool.query(
    "delete from private.rate_limit_buckets where key_hash=any($1::text[])",
    [keys],
  );
  await deleteLocalCaptures(captures);
  await runtime.end();
  await pool.end();
}, 30000);
async function setup(verified = true) {
  const email = `reply-${randomUUID()}@example.test`,
    ip = randomUUID();
  budget("contact:ip:v1", ip);
  budget("contact:email:v1", email);
  const c = await submitContact(
    {
      request_id: randomUUID(),
      name: "Guest reply QA",
      email,
      topic: "other",
      message: "PRIVATE original enquiry details for test",
      consent: true,
    },
    ip,
  );
  refs.push(c.reference);
  const s = { reference: c.reference, session_secret: token() };
  let challenge_id = "";
  if (verified) {
    budget("guest-support:request-ip:v1", ip);
    budget("guest-support:request-email:v1", email);
    budget("guest-support:verify-ip:v1", ip);
    ({ challenge_id } = await requestGuestChallenge(
      {
        reference: c.reference,
        email,
        request_id: randomUUID(),
        consent: true,
      },
      ip,
    ));
    await verifyGuestChallenge(
      {
        challenge_id,
        code: guestVerificationCode(challenge_id),
        session_secret: s.session_secret,
      },
      ip,
    );
  }
  return { ...s, email, challenge_id };
}
async function guest(
  c: any,
  body = "PRIVATE guest follow-up",
  request_id = randomUUID(),
) {
  const ip = randomUUID();
  budget("guest-support:reply-ip:v1", ip);
  budget("guest-support:reply-case:v1", c.reference);
  return replyAsGuest(
    {
      reference: c.reference,
      session_secret: c.session_secret,
      body,
      request_id,
    },
    ip,
  );
}
async function staff(
  c: any,
  body = "PRIVATE staff reply",
  request_id = randomUUID(),
  expected_version?: number,
) {
  const v =
    expected_version ??
    (
      await one(pool, "select version from private.support_cases where id=$1", [
        c.reference,
      ])
    ).version;
  return transaction((db) =>
    replyAsStaff(db, c.reference, admin(), {
      body,
      request_id,
      expected_version: v,
    }),
  );
}
const auth = (c: any) => ({
  reference: c.reference,
  session_secret: c.session_secret,
});
async function http(path: string, body?: any, bearer?: string) {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
it("supports real anonymous and MFA-admin HTTP replies with minimal guest projection and runtime grants", async () => {
  const c = await setup();
  budget("guest-support:reply-ip:v1", "127.0.0.1");
  budget("guest-support:reply-case:v1", c.reference);
  const a = await http("guest-support/reply", {
    ...auth(c),
    body: "PRIVATE HTTP guest reply",
    request_id: randomUUID(),
  });
  expect(a.status).toBe(200);
  const path = `admin/support-cases/${c.reference}/guest-messages`,
    payload = {
      body: "PRIVATE HTTP staff answer",
      request_id: randomUUID(),
      expected_version: 1,
    };
  expect((await http(path, payload, f.people.password.token)).status).toBe(403);
  expect((await http(path, payload, f.people.requester.token)).status).toBe(
    403,
  );
  expect((await http(path, payload, f.people.admin.token)).status).toBe(200);
  const r = await http("guest-support/read", auth(c));
  expect(r.status).toBe(200);
  expect(r.data.status).toBe("waiting_on_requester");
  expect(r.data.messages.total).toBe(2);
  expect(r.data.messages.items[0]).toMatchObject({
    author_kind: "staff",
    body: payload.body,
  });
  for (const m of r.data.messages.items)
    expect(Object.keys(m).sort()).toEqual([
      "author_kind",
      "body",
      "created_at",
      "id",
    ]);
  expect((await http(path, undefined, f.people.admin.token)).data.total).toBe(
    2,
  );
  expect(
    (
      await http("guest-support/preferences", {
        ...auth(c),
        enabled: false,
        expected_version: r.data.email_updates.version,
      })
    ).status,
  ).toBe(200);
});
it("serializes concurrent retry receipts and rejects changed bodies without duplicating events", async () => {
  const c = await setup(),
    id = randomUUID();
  const result = await Promise.all([
    guest(c, "Same reply", id),
    guest(c, "Same reply", id),
  ]);
  expect(new Set(result.map((x) => x.id)).size).toBe(1);
  expect(result.map((x) => x.replayed).sort()).toEqual([false, true]);
  await expect(guest(c, "Changed reply", id)).rejects.toMatchObject({
    status: 409,
  });
  const sid = randomUUID();
  const s = await staff(c, "Same staff reply", sid);
  expect(await staff(c, "Same staff reply", sid, 1)).toEqual({
    ...s,
    replayed: true,
  });
  await expect(staff(c, "Changed staff reply", sid, 1)).rejects.toMatchObject({
    status: 409,
  });
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.outbox where resource_type='support_guest_message' and metadata->>'case_id'=$1",
        [c.reference],
      )
    ).n,
  ).toBe(2);
});
it("reopens resolved guest cases and resumes waiting clocks with immutable guest actor provenance", async () => {
  const c = await setup();
  await staff(c);
  const waiting = await one(
    pool,
    "select * from private.support_cases where id=$1",
    [c.reference],
  );
  expect(waiting.status).toBe("waiting_on_requester");
  expect(waiting.response_due_at).toBeNull();
  const m = await guest(c);
  const active = await one(
    pool,
    "select * from private.support_cases where id=$1",
    [c.reference],
  );
  expect(active.status).toBe("in_progress");
  expect(active.response_phase).toBeGreaterThan(waiting.response_phase);
  expect(active.response_due_at).toBeTruthy();
  const t = await one(
    pool,
    "select * from private.support_case_transitions where guest_message_id=$1",
    [m.id],
  );
  expect(t.actor_id).toBeNull();
  const e = await one(pool, "select * from private.outbox where id=$1", [
    t.event_id,
  ]);
  expect(await supportCaseContext(pool, e, f.people.admin.id)).not.toBeNull();
  expect(
    await supportCaseContext(
      pool,
      { ...e, actor_id: f.people.admin.id },
      f.people.admin.id,
    ),
  ).toBeNull();
  await guest(c);
  expect(
    (
      await one(
        pool,
        "select response_due_at from private.support_cases where id=$1",
        [c.reference],
      )
    ).response_due_at,
  ).toEqual(active.response_due_at);
  await transaction((db) =>
    changeSupportCase(db, c.reference, admin(), {
      action: "status",
      status: "resolved",
      expected_version: active.version,
      reason: "Enquiry resolved in synthetic QA.",
    }),
  );
  await expect(staff(c)).rejects.toMatchObject({ status: 409 });
  await guest(c);
  expect((await readGuestSupport(auth(c))).status).toBe("open");
});
it("requires current proof, session, case and administrator authority even for retry", async () => {
  const c = await setup(),
    other = await setup();
  await expect(
    guest({ ...c, reference: other.reference }),
  ).rejects.toMatchObject({ status: 401 });
  const id = randomUUID();
  await staff(c, "A staff reply", id);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    await expect(staff(c, "A staff reply", id, 1)).rejects.toMatchObject({
      status: 403,
    });
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
  await closeGuestAccess(auth(c));
  await expect(guest(c)).rejects.toMatchObject({ status: 401 });
  await expect(
    updateGuestPreferences({ ...auth(c), enabled: false, expected_version: 1 }),
  ).rejects.toMatchObject({ status: 401 });
  await pool.query(
    "update private.guest_support_challenges set revoked_at=clock_timestamp() where id=$1",
    [other.challenge_id],
  );
  await expect(guest(other)).rejects.toMatchObject({ status: 401 });
  await expect(staff(other)).rejects.toMatchObject({ status: 409 });
  const unverified = await setup(false);
  await expect(staff(unverified)).rejects.toMatchObject({ status: 409 });
});
it("rechecks guest session expiry after a case lock wait", async () => {
  const c = await setup(),
    db = await pool.connect();
  await db.query("begin");
  try {
    await db.query(
      "select id from private.support_cases where id=$1 for update",
      [c.reference],
    );
    await db.query(
      "update private.guest_support_sessions set expires_at=clock_timestamp()+interval '0.1 second' where challenge_id=$1",
      [c.challenge_id],
    );
    const p = guest(c).then(
      () => false,
      (e) => e.status === 401,
    );
    await new Promise((r) => setTimeout(r, 200));
    await db.query("commit");
    expect(await p).toBe(true);
  } finally {
    await db.query("rollback");
    db.release();
  }
});
it("paginates more than 25 replies without leaking other cases or accepting foreign cursors", async () => {
  const c = await setup(),
    other = await setup();
  for (let n = 0; n < 27; n++) await guest(c, `Guest message ${n}`);
  const first = await readGuestSupport(auth(c));
  expect(first.messages.items).toHaveLength(25);
  expect(first.messages.total).toBe(27);
  expect(first.messages.next_cursor).toBeTruthy();
  const second = await readGuestSupport({
    ...auth(c),
    after: first.messages.next_cursor,
  });
  expect(second.messages.items).toHaveLength(2);
  expect(
    new Set(
      [...first.messages.items, ...second.messages.items].map((m: any) => m.id),
    ).size,
  ).toBe(27);
  await expect(
    readGuestSupport({ ...auth(other), after: first.messages.next_cursor }),
  ).rejects.toMatchObject({ status: 400 });
  const previous = await readGuestSupport({
    ...auth(c),
    before: second.messages.previous_cursor,
  });
  expect(previous.messages.items).toEqual(first.messages.items);
});
it("validates event receipts and current staff visibility without putting message text in outbox", async () => {
  const c = await setup(),
    m = await guest(c),
    e = await one(pool, "select * from private.outbox where resource_id=$1", [
      m.id,
    ]);
  expect(JSON.stringify(e)).not.toContain("PRIVATE");
  expect(await guestMessageContext(pool, e, f.people.admin.id)).not.toBeNull();
  expect(
    await guestMessageContext(
      pool,
      { ...e, metadata: { case_id: randomUUID() } },
      f.people.admin.id,
    ),
  ).toBeNull();
  expect(await guestMessageContext(pool, e, f.people.requester.id)).toBeNull();
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect(await guestMessageContext(pool, e, f.people.admin.id)).toBeNull();
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
async function held(c: any) {
  // Hold an actual reply delivery beyond worker scheduling, then explicitly claim it.
  await transaction(async (db) => {
    const v = await one(
      db,
      "select version from private.support_cases where id=$1",
      [c.reference],
    );
    await replyAsStaff(db, c.reference, admin(), {
      request_id: randomUUID(),
      body: "PRIVATE content stays inside the enquiry",
      expected_version: v.version,
    });
    await db.query(
      "update private.guest_support_deliveries set next_attempt_at=clock_timestamp()+interval '1 day' where case_id=$1",
      [c.reference],
    );
  });
  return one(
    pool,
    "select * from private.guest_support_deliveries where case_id=$1 and purpose='reply' order by created_at desc limit 1",
    [c.reference],
  );
}
async function owned(d: any) {
  return one(
    pool,
    "update private.guest_support_deliveries set status='sending',attempts=1,claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds' where id=$1 returning id,claim_token,attempts",
    [d.id, randomUUID()],
  );
}
it("honours opt-out/version boundaries and suppresses outdated status notices before SMTP", async () => {
  const c = await setup(),
    d = await held(c),
    claim = await owned(d);
  await updateGuestPreferences({
    ...auth(c),
    enabled: false,
    expected_version: 1,
  });
  let sent = false;
  await deliverGuestUpdate(claim, async () => {
    sent = true;
  });
  expect(sent).toBe(false);
  expect(
    (
      await one(
        pool,
        "select status from private.guest_support_deliveries where id=$1",
        [d.id],
      )
    ).status,
  ).toBe("suppressed");
  await updateGuestPreferences({
    ...auth(c),
    enabled: true,
    expected_version: 2,
  });
  expect(await guestUpdateContext(pool, d.id)).toBeUndefined();
  await expect(
    updateGuestPreferences({ ...auth(c), enabled: false, expected_version: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  const status = await one(
    pool,
    "select * from private.guest_support_deliveries where case_id=$1 and purpose='status'",
    [c.reference],
  );
  await guest(c);
  expect(await guestUpdateContext(pool, status.id)).toBeUndefined();
  // Verification refresh must preserve explicit opt-out.
  await updateGuestPreferences({
    ...auth(c),
    enabled: false,
    expected_version: 3,
  });
  const ip = randomUUID();
  budget("guest-support:request-ip:v1", ip);
  budget("guest-support:verify-ip:v1", ip);
  const q = await requestGuestChallenge(
    {
      reference: c.reference,
      email: c.email,
      request_id: randomUUID(),
      consent: true,
    },
    ip,
  );
  await verifyGuestChallenge(
    {
      challenge_id: q.challenge_id,
      code: guestVerificationCode(q.challenge_id),
      session_secret: token(),
    },
    ip,
  );
  expect((await readGuestSupport(auth(c))).email_updates.enabled).toBe(false);
});
it("fences ambiguous SMTP outcomes and reconciles exact locally captured generic notices", async () => {
  const c = await setup(),
    d = await held(c),
    claim = await owned(d);
  const smtp = nodemailer.createTransport({
    host: "127.0.0.1",
    port: 55425,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await deliverGuestUpdate(claim, async (mail) => {
      expect(mail.text).not.toContain("PRIVATE");
      expect(mail.text).not.toContain(c.session_secret);
      await smtp.sendMail(mail);
      throw new EmailTransportError("ambiguous");
    });
  } finally {
    smtp.close();
  }
  expect(
    (
      await one(
        pool,
        "select status from private.guest_support_deliveries where id=$1",
        [d.id],
      )
    ).status,
  ).toBe("ambiguous");
  expect(await claimGuestUpdate(d.id)).toBeNull();
  expect(await reconcileGuestUpdate(d.id)).toBe(true);
  expect(
    (
      await one(
        pool,
        "select status from private.guest_support_deliveries where id=$1",
        [d.id],
      )
    ).status,
  ).toBe("accepted");
});
it("retries explicit rejection, fences stale claims and recovers crashed attempts without blind resend", async () => {
  const c = await setup(),
    d = await held(c),
    claim = await owned(d);
  let sent = false;
  await deliverGuestUpdate(
    { ...claim, claim_token: randomUUID() },
    async () => {
      sent = true;
    },
  );
  expect(sent).toBe(false);
  await deliverGuestUpdate(claim, async () => {
    throw new EmailTransportError("retryable");
  });
  expect(
    (
      await one(
        pool,
        "select status from private.guest_support_deliveries where id=$1",
        [d.id],
      )
    ).status,
  ).toBe("queued");
  const next = await owned(d);
  await pool.query(
    "update private.guest_support_deliveries set smtp_started_at=clock_timestamp(),lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [d.id],
  );
  expect(await claimGuestUpdate(next.id)).toBeNull();
  expect(
    (
      await one(
        pool,
        "select status from private.guest_support_deliveries where id=$1",
        [d.id],
      )
    ).status,
  ).toBe("ambiguous");
});
it("keeps message receipts immutable and denies browser database access", async () => {
  const c = await setup(),
    m = await guest(c);
  await expect(
    runtime.query(
      "update private.guest_support_messages set body=$2 where id=$1",
      [m.id, "rewritten"],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"])
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query("select * from private.guest_support_messages");
      }),
    ).rejects.toMatchObject({ code: "42501" });
});
it("rolls back message, transition, timer and delivery together when persisted event creation fails", async () => {
  const c = await setup(),
    before = await one(
      pool,
      "select version,response_phase,response_due_at from private.support_cases where id=$1",
      [c.reference],
    ),
    constraint = `test_guest_reply_${randomUUID().replaceAll("-", "")}`;
  await pool.query(
    `alter table private.outbox add constraint ${constraint} check(event_type<>'support.case_status_changed' or resource_id<>'${c.reference}'::uuid) not valid`,
  );
  try {
    await expect(staff(c)).rejects.toMatchObject({ code: "23514" });
  } finally {
    await pool.query(
      `alter table private.outbox drop constraint ${constraint}`,
    );
  }
  expect(
    await one(
      pool,
      "select version,response_phase,response_due_at from private.support_cases where id=$1",
      [c.reference],
    ),
  ).toEqual(before);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.guest_support_messages where case_id=$1",
        [c.reference],
      )
    ).n,
  ).toBe(0);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.guest_support_deliveries where case_id=$1",
        [c.reference],
      )
    ).n,
  ).toBe(0);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.outbox where resource_type='support_guest_message' and metadata->>'case_id'=$1",
        [c.reference],
      )
    ).n,
  ).toBe(0);
});
it("revalidates queued email, push, API and Supabase notification visibility after administrator demotion", async () => {
  const { waitForNotificationCapture } =
    await import("./helpers/notification-capture.ts");
  const { canReceive } = await import("../apps/api/src/events.ts");
  const c = await setup(),
    m = await guest(c),
    e = await one(pool, "select * from private.outbox where resource_id=$1", [
      m.id,
    ]);
  const cap = await waitForNotificationCapture(e.id, f.people.admin.id);
  const envelope = {
    event_id: e.id,
    user_id: f.people.admin.id,
    email: f.people.admin.email,
    category: "SERVICE",
    account_state: "active",
  };
  expect(await canReceive(pool, envelope, "email")).toBe(true);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect(await canReceive(pool, envelope, "email")).toBe(false);
    expect(await canReceive(pool, envelope, "push")).toBe(false);
    expect(
      (
        await http(
          `notifications/${cap.delivery.notification_id}`,
          undefined,
          f.people.admin.token,
        )
      ).status,
    ).toBe(404);
    const r = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/notifications?id=eq.${cap.delivery.notification_id}`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${f.people.admin.token}`,
        },
      },
    );
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([]);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("does not send guest updates after proof revocation", async () => {
  const c = await setup(),
    d = await held(c),
    claim = await owned(d);
  await pool.query(
    "update private.guest_support_challenges set revoked_at=clock_timestamp() where id=$1",
    [c.challenge_id],
  );
  let sent = false;
  await deliverGuestUpdate(claim, async () => {
    sent = true;
  });
  expect(sent).toBe(false);
});
