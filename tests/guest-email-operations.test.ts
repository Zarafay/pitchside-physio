import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { submitContact } from "../apps/api/src/public-contact.ts";
import {
  guestMailOperation,
  observeGuestEmail,
  monitorGuestEmail,
} from "../apps/api/src/guest-email-operations.ts";
import { replyAsStaff } from "../apps/api/src/guest-support-messages.ts";
import { deliverGuestVerificationMail } from "../apps/api/src/guest-support-mail.ts";
import { EmailTransportError } from "../apps/api/src/email-transport.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture;
const refs: string[] = [],
  ids: string[] = [],
  keys: string[] = [],
  incidents = new Set<string>(),
  captures = new Set<string>();
let initialGlobal: string[] = [];
const runtime = runtimePool();
const admin = () => ({ ...f.people.admin, mfa_verified: true });
beforeAll(async () => {
  initialGlobal = (
    await rows(
      pool,
      "select id from private.operational_incidents where source_key='guest-email:local'",
    )
  ).map((x) => x.id);
  f = await createRefundFixture();
});
afterAll(async () => {
  const ds = await rows(
    pool,
    `select q.smtp_message_id,c.email smtp_recipient,q.smtp_content_hash from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id where c.id=any($1::uuid[]) union all select smtp_message_id,smtp_recipient,smtp_content_hash from private.guest_support_deliveries where case_id=any($1::uuid[])`,
    [refs],
  );
  for (const d of ds)
    if (d.smtp_message_id) {
      const e = await findLocalCapture(d);
      if (e.outcome === "matched") captures.add(e.capture_id);
    }
  const msg = await rows(
    pool,
    "select id from private.guest_support_messages where case_id=any($1::uuid[])",
    [refs],
  );
  await pool.query(
    "delete from private.support_contacts where id=any($1::uuid[])",
    [refs],
  );
  await monitorGuestEmail();
  for (const x of await rows(
    pool,
    "select id from private.operational_incidents where source_key='guest-email:local' and not(id=any($1::uuid[]))",
    [initialGlobal],
  ))
    incidents.add(x.id);
  for (const x of await rows(
    pool,
    "select id from private.operational_incidents where source_key=any($1::text[])",
    [refs.map((r) => "guest-email:" + r)],
  ))
    incidents.add(x.id);
  await pool.query(
    "delete from private.guest_mail_operations where delivery_id=any($1::uuid[]) or actor_id=$2",
    [ids, f.people.admin.id],
  );
  await cleanupRefundFixture(f, {
    resources: [...refs, ...ids, ...incidents, ...msg.map((x) => x.id)],
  });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [[...incidents]],
  );
  await pool.query(
    "delete from private.rate_limit_buckets where key_hash=any($1::text[])",
    [keys],
  );
  await deleteLocalCaptures(captures);
  await runtime.end();
  await pool.end();
}, 30000);
async function contact() {
  const email = `ops-${randomUUID()}@example.test`,
    ip = randomUUID();
  for (const [scope, x] of [
    ["contact:email:v1", email],
    ["contact:ip:v1", ip],
  ])
    keys.push(rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, x));
  const c = await submitContact(
    {
      request_id: randomUUID(),
      name: "Synthetic mail operations",
      email,
      topic: "other",
      message: "PRIVATE original enquiry",
      consent: true,
    },
    ip,
  );
  refs.push(c.reference);
  return { ...c, email };
}
async function code(c: any, status = "failed") {
  const q = await one(
    pool,
    `insert into private.guest_support_challenges(request_id,request_hash,contact_id,consent_version,expires_at,mail_status,mail_attempts) values($1,$2,$3,'test-only',clock_timestamp()+interval '10 minutes',$4,1) returning *`,
    [randomUUID(), randomBytes(32).toString("hex"), c.reference, status],
  );
  ids.push(q.id);
  return q;
}
function command(d: any, action = "close", extra: any = {}) {
  return {
    request_id: randomUUID(),
    action,
    expected_revision: d.ops_revision,
    reason: "Synthetic operations review with recorded reason",
    ...extra,
  };
}
async function api(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
const route = (kind: string, id: string) => `/admin/guest-email/${kind}/${id}`;
it("denies absent, ordinary and password-only identities before a recovery action; current MFA succeeds", async () => {
  const c = await contact(),
    q = await code(c),
    v = command(q);
  for (const who of ["", "requester", "practitioner", "password"])
    expect((await api(route("verification", q.id), v, who)).status).toBe(
      who ? 403 : 401,
    );
  for (const who of ["", "requester", "password"])
    expect(
      (await api("/admin/guest-email/invalid/not-a-uuid", v, who)).status,
    ).toBe(who ? 403 : 401);
  const r = await api(route("verification", q.id), v);
  expect(r.status).toBe(200);
  expect(r.data.outcome).toBe("closed");
  const row = await one(
    runtime,
    "select mail_status,ops_closed_at from private.guest_support_challenges where id=$1",
    [q.id],
  );
  expect(row.mail_status).toBe("failed");
  expect(row.ops_closed_at).toBeTruthy();
  const replay = await api(route("verification", q.id), v);
  expect(replay.data.replayed).toBe(true);
  expect(
    (
      await api(route("verification", q.id), {
        ...v,
        reason: "A different changed reason for same request",
      })
    ).status,
  ).toBe(409);
});
it("paginates 111 guest email records with text cursors, safe projections and real reference filtering", async () => {
  const c = await contact();
  await pool.query(
    `insert into private.guest_support_challenges(request_id,request_hash,contact_id,consent_version,created_at,expires_at,mail_status) select gen_random_uuid(),repeat('a',64),$1,'test-only','2020-01-01'::timestamptz+(n/3)*interval '1 microsecond',clock_timestamp()+interval '1 day','suppressed' from generate_series(1,111)n`,
    [c.reference],
  );
  const url = `/admin/queues/guest_email?filter=all&q=${c.reference}`,
    a = await api(url);
  expect(a.status).toBe(200);
  expect(a.data.total).toBe(111);
  expect(a.data.items).toHaveLength(25);
  const b = (await api(url + "&after=" + a.data.next_cursor)).data;
  expect((await api(url + "&before=" + b.previous_cursor)).data.items).toEqual(
    a.data.items,
  );
  const seen = new Set<string>();
  let page = a.data;
  for (let n = 0; n < 8; n++) {
    for (const row of page.items) {
      seen.add(row.id);
      expect(row.id).toMatch(/^verification:/);
      for (const key of [
        "email",
        "smtp_recipient",
        "smtp_message_id",
        "smtp_content_hash",
        "code",
        "request_hash",
        "claim_token",
        "message",
      ])
        expect(row).not.toHaveProperty(key);
    }
    if (!page.next_cursor) break;
    page = (await api(url + "&after=" + page.next_cursor)).data;
  }
  expect(seen.size).toBe(111);
  expect(
    (
      await api(
        `/admin/queues/guest_email?filter=attention&q=${c.reference}&after=${a.data.next_cursor}`,
      )
    ).status,
  ).toBe(400);
});
it("queues one bounded retry through HTTP and captures actual local SMTP without exposing the code", async () => {
  const c = await contact(),
    q = await code(c),
    v = command(q, "retry");
  const r = await api(route("verification", q.id), v);
  expect(r.status).toBe(200);
  expect(r.data.outcome).toBe("retried");
  await expect
    .poll(
      async () => {
        const d = await one(
          pool,
          "select q.*,c.email smtp_recipient from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id where q.id=$1",
          [q.id],
        );
        return d.mail_status === "accepted"
          ? (await findLocalCapture(d)).outcome
          : d.mail_status;
      },
      { timeout: 15000, interval: 100 },
    )
    .toBe("matched");
  expect((await api(route("verification", q.id), v)).data.replayed).toBe(true);
  expect(
    (
      await one(
        pool,
        "select ops_retry_count from private.guest_support_challenges where id=$1",
        [q.id],
      )
    ).ops_retry_count,
  ).toBe(1);
});
it("enforces retry limits, expiry and optimistic row revisions", async () => {
  const c = await contact(),
    q = await code(c);
  await pool.query(
    "update private.guest_support_challenges set ops_retry_count=2 where id=$1",
    [q.id],
  );
  await expect(
    guestMailOperation("verification", q.id, admin(), command(q, "retry")),
  ).rejects.toMatchObject({ status: 409 });
  let d = await one(
    pool,
    "select * from private.guest_support_challenges where id=$1",
    [q.id],
  );
  await expect(
    guestMailOperation("verification", q.id, admin(), command(d, "retry")),
  ).rejects.toMatchObject({ status: 409 });
  await pool.query(
    "update private.guest_support_challenges set ops_retry_count=0,created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' where id=$1",
    [q.id],
  );
  d = await one(
    pool,
    "select * from private.guest_support_challenges where id=$1",
    [q.id],
  );
  await expect(
    guestMailOperation("verification", q.id, admin(), command(d, "retry")),
  ).rejects.toMatchObject({ status: 409 });
});
async function ambiguous(c: any) {
  const q = await code(c, "sending"),
    claim = await one(
      pool,
      "update private.guest_support_challenges set claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds' where id=$1 returning id,claim_token,mail_attempts",
      [q.id, randomUUID()],
    );
  const smtp = nodemailer.createTransport({
    host: "127.0.0.1",
    port: 55425,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await deliverGuestVerificationMail(claim, async (mail) => {
      await smtp.sendMail(mail);
      throw new EmailTransportError("ambiguous");
    });
  } finally {
    smtp.close();
  }
  return one(
    pool,
    "select * from private.guest_support_challenges where id=$1",
    [q.id],
  );
}
it("reconciles an actual uncertain SMTP send using exact evidence with no second send", async () => {
  const c = await contact(),
    q = await ambiguous(c),
    v = command(q, "reconcile");
  const r = await api(route("verification", q.id), v);
  expect(r.status).toBe(200);
  expect(r.data.outcome).toBe("matched");
  const d = await one(
    pool,
    "select * from private.guest_support_challenges where id=$1",
    [q.id],
  );
  expect(d.mail_status).toBe("accepted");
  expect(d.ops_capture_id).toBeTruthy();
  expect(d.ops_retry_count).toBe(0);
  expect((await api(route("verification", q.id), v)).data.replayed).toBe(true);
});
it("never retries ambiguity; absent or mismatched evidence keeps the original attempt held", async () => {
  const c = await contact(),
    q = await ambiguous(c);
  await expect(
    guestMailOperation("verification", q.id, admin(), command(q, "retry")),
  ).rejects.toMatchObject({ status: 409 });
  for (const outcome of [
    "not_found",
    "mismatch",
    "multiple",
    "unavailable",
  ] as const) {
    const r = await guestMailOperation(
      "verification",
      q.id,
      admin(),
      command(q, "reconcile"),
      async () => ({ outcome }),
    );
    expect(r.outcome).toBe(outcome);
    expect(
      (
        await one(
          pool,
          "select mail_status from private.guest_support_challenges where id=$1",
          [q.id],
        )
      ).mail_status,
    ).toBe("ambiguous");
  }
  await guestMailOperation("verification", q.id, admin(), command(q));
  expect(
    await one(
      pool,
      "select mail_status,ops_closed_at from private.guest_support_challenges where id=$1",
      [q.id],
    ),
  ).toMatchObject({
    mail_status: "ambiguous",
    ops_closed_at: expect.anything(),
  });
});
it("rechecks administrator authority and attempt revision after external evidence lookup", async () => {
  const c = await contact(),
    q = await ambiguous(c);
  try {
    await expect(
      guestMailOperation(
        "verification",
        q.id,
        admin(),
        command(q, "reconcile"),
        async () => {
          await pool.query(
            "update public.profiles set is_admin=false where id=$1",
            [f.people.admin.id],
          );
          return { outcome: "not_found" };
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
  await expect(
    guestMailOperation(
      "verification",
      q.id,
      admin(),
      command(q, "reconcile"),
      async () => {
        await pool.query(
          "update private.guest_support_challenges set next_attempt_at=clock_timestamp() where id=$1",
          [q.id],
        );
        return { outcome: "not_found" };
      },
    ),
  ).rejects.toMatchObject({ status: 409 });
});
it("checks current guest update preferences before manually retrying a failed update", async () => {
  const c = await contact(),
    q = await code(c, "suppressed");
  await pool.query(
    "update private.guest_support_challenges set verified_at=clock_timestamp() where id=$1",
    [q.id],
  );
  await pool.query(
    "insert into private.guest_support_preferences(contact_id,proof_id) values($1,$2)",
    [c.reference, q.id],
  );
  await transaction(async (db) => {
    await replyAsStaff(db, c.reference, admin(), {
      request_id: randomUUID(),
      body: "PRIVATE staff reply body",
      expected_version: 1,
    });
    await db.query(
      "update private.guest_support_deliveries set status='failed',next_attempt_at=clock_timestamp()+interval '1 day' where case_id=$1",
      [c.reference],
    );
  });
  const d = await one(
    pool,
    "select * from private.guest_support_deliveries where case_id=$1 and purpose='reply'",
    [c.reference],
  );
  ids.push(d.id);
  await pool.query(
    "update private.guest_support_preferences set enabled=false,version=version+1 where contact_id=$1",
    [c.reference],
  );
  await expect(
    guestMailOperation("update", d.id, admin(), command(d, "retry")),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await guestMailOperation("update", d.id, admin(), command(d))).outcome,
  ).toBe("closed");
});
it("rolls back a queued retry if its immutable operation receipt fails to persist", async () => {
  const c = await contact(),
    q = await code(c),
    v = command(q, "retry"),
    constraint = `test_guest_mail_${randomUUID().replaceAll("-", "")}`;
  await pool.query(
    `alter table private.guest_mail_operations add constraint ${constraint} check(request_id<>'${v.request_id}'::uuid) not valid`,
  );
  try {
    await expect(
      guestMailOperation("verification", q.id, admin(), v),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await pool.query(
      `alter table private.guest_mail_operations drop constraint ${constraint}`,
    );
  }
  expect(
    await one(
      pool,
      "select mail_status,ops_retry_count,ops_revision from private.guest_support_challenges where id=$1",
      [q.id],
    ),
  ).toEqual({ mail_status: "failed", ops_retry_count: 0, ops_revision: 1 });
});
it("opens and deduplicates real lag/held incidents, ignores future or expired queued codes and recovers without claiming delivery", async () => {
  const c = await contact(),
    q = await code(c, "suppressed");
  await transaction(async (db) => {
    await db.query(
      "update private.guest_support_challenges set mail_status='queued',next_attempt_at=clock_timestamp()+interval '1 hour' where id=$1",
      [q.id],
    );
    expect(await observeGuestEmail(db, c.reference)).toEqual([]);
    await db.query(
      "update private.guest_support_challenges set next_attempt_at=clock_timestamp()-interval '1 hour' where id=$1",
      [q.id],
    );
    const a = await observeGuestEmail(db, c.reference);
    expect(a).toHaveLength(1);
    a.forEach((id) => incidents.add(id));
    await observeGuestEmail(db, c.reference);
    expect(
      (
        await one(
          db,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='ops.queue_lag'",
          [a[0]],
        )
      ).n,
    ).toBe(1);
    await db.query(
      "update private.guest_support_challenges set created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' where id=$1",
      [q.id],
    );
    await observeGuestEmail(db, c.reference);
    expect(
      (
        await one(
          db,
          "select status from private.operational_incidents where id=$1",
          [a[0]],
        )
      ).status,
    ).toBe("recovered");
    await db.query(
      "update private.guest_support_challenges set mail_status='ambiguous' where id=$1",
      [q.id],
    );
    (await observeGuestEmail(db, c.reference)).forEach((id) =>
      incidents.add(id),
    );
    expect(
      (
        await one(
          db,
          "select status from private.operational_incidents where source_key=$1 and kind='ops.email_blocked'",
          ["guest-email:" + c.reference],
        )
      ).status,
    ).toBe("open");
    await db.query(
      "update private.guest_support_challenges set ops_closed_at=clock_timestamp(),ops_closed_by=$2 where id=$1",
      [q.id, f.people.admin.id],
    );
    await observeGuestEmail(db, c.reference);
    expect(
      (
        await one(
          db,
          "select status from private.operational_incidents where source_key=$1 and kind='ops.email_blocked'",
          ["guest-email:" + c.reference],
        )
      ).status,
    ).toBe("recovered");
  });
});
it("keeps operation receipts immutable and unavailable to browser database roles", async () => {
  const c = await contact(),
    q = await code(c);
  await guestMailOperation("verification", q.id, admin(), command(q));
  await expect(
    runtime.query(
      "delete from private.guest_mail_operations where delivery_id=$1",
      [q.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"])
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query("select * from private.guest_mail_operations");
      }),
    ).rejects.toMatchObject({ code: "42501" });
});
it("reconciles the update-email transport through the real restricted HTTP endpoint", async () => {
  const { deliverGuestUpdate } =
    await import("../apps/api/src/guest-support-updates.ts");
  const c = await contact(),
    q = await code(c, "suppressed");
  await pool.query(
    "update private.guest_support_challenges set verified_at=clock_timestamp() where id=$1",
    [q.id],
  );
  await pool.query(
    "insert into private.guest_support_preferences(contact_id,proof_id) values($1,$2)",
    [c.reference, q.id],
  );
  const d = await transaction(async (db) => {
    await replyAsStaff(db, c.reference, admin(), {
      request_id: randomUUID(),
      body: "PRIVATE update test body",
      expected_version: 1,
    });
    await db.query(
      "update private.guest_support_deliveries set next_attempt_at=clock_timestamp()+interval '1 day' where case_id=$1",
      [c.reference],
    );
    return one(
      db,
      "update private.guest_support_deliveries set status='sending',attempts=1,claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds' where case_id=$1 and purpose='reply' returning *",
      [c.reference, randomUUID()],
    );
  });
  ids.push(d.id);
  const smtp = nodemailer.createTransport({
    host: "127.0.0.1",
    port: 55425,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await deliverGuestUpdate(d, async (mail) => {
      await smtp.sendMail(mail);
      throw new EmailTransportError("ambiguous");
    });
  } finally {
    smtp.close();
  }
  const held = await one(
    pool,
    "select * from private.guest_support_deliveries where id=$1",
    [d.id],
  );
  const r = await api(route("update", d.id), command(held, "reconcile"));
  expect(r.status).toBe(200);
  expect(r.data.outcome).toBe("matched");
  expect(
    await one(
      pool,
      "select status,ops_capture_id from private.guest_support_deliveries where id=$1",
      [d.id],
    ),
  ).toMatchObject({ status: "accepted", ops_capture_id: expect.any(String) });
});
it("blocks verification retry and final SMTP when the destination is suppressed", async () => {
  const c = await contact(),
    q = await code(c);
  await pool.query(
    "insert into private.email_suppressions(email,reason) values($1,'Synthetic test suppression')",
    [c.email],
  );
  try {
    await expect(
      guestMailOperation("verification", q.id, admin(), command(q, "retry")),
    ).rejects.toMatchObject({ status: 409 });
    const claim = await one(
      pool,
      "update private.guest_support_challenges set mail_status='sending',claim_token=$2,lease_expires_at=clock_timestamp()+interval '60 seconds' where id=$1 returning id,claim_token,mail_attempts",
      [q.id, randomUUID()],
    );
    let sent = false;
    await deliverGuestVerificationMail(claim, async () => {
      sent = true;
    });
    expect(sent).toBe(false);
    expect(
      (
        await one(
          pool,
          "select mail_status from private.guest_support_challenges where id=$1",
          [q.id],
        )
      ).mail_status,
    ).toBe("suppressed");
  } finally {
    await pool.query("delete from private.email_suppressions where email=$1", [
      c.email,
    ]);
  }
});
