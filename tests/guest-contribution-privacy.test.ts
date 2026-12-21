import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import {
  replyAsGuest,
  replyAsStaff,
  readGuestMessages,
  guestMessageContext,
} from "../apps/api/src/guest-support-messages.ts";
import { readGuestSupport } from "../apps/api/src/guest-support-access.ts";
import {
  guestUpdateContext,
  deliverGuestUpdate,
} from "../apps/api/src/guest-support-updates.ts";
import { guestMailOperation } from "../apps/api/src/guest-email-operations.ts";
import { submitContact } from "../apps/api/src/public-contact.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import { processAccountClosures } from "../apps/api/src/account-closure.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import { verifyFixtureTotp } from "./helpers/totp.ts";
let f: RefundFixture,
  reference: string,
  secret: string,
  own: any,
  other: any,
  guest: any,
  reviewId: string,
  closureId: string,
  update: any;
const runtime = runtimePool(),
  keys: string[] = [],
  resources: string[] = [],
  captures = new Set<string>();
const actor = () => ({
  ...f.people.requester,
  is_admin: true,
  mfa_verified: true,
});
const admin = () => ({ ...f.people.admin, mfa_verified: true });
const password = localDemoPassword();
async function http(path: string, who: any, body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${who.token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
function budget(s: string, v: string) {
  keys.push(rateLimitKey(process.env.RATE_LIMIT_SECRET!, s, v));
}
beforeAll(async () => {
  f = await createRefundFixture();
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    f.people.requester.id,
  ]);
  const client = createAuthClient();
  const login = await client.auth.signInWithPassword({
    email: f.people.requester.email,
    password,
  });
  expect(login.error).toBeNull();
  const factor = await client.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Guest privacy QA",
  });
  expect(factor.error).toBeNull();
  f.people.requester.token = (
    await verifyFixtureTotp(
      client.auth.mfa,
      factor.data!.id,
      factor.data!.totp.secret,
    )
  ).access_token;
  const connect = await one(
    pool,
    "insert into private.connect_accounts(user_id,platform_id,account_id,create_started_at) values($1,'acct_retention_platform','acct_retention_subject',now()) returning id",
    [f.people.practitioner.id],
  );
  resources.push(connect.id);
  await pool.query(
    "insert into private.connect_operations(request_id,connect_id,actor_id,request_hash,action,reason,outcome) values($1,$2,$3,repeat('a',64),'retry','configuration_corrected','retried')",
    [randomUUID(), connect.id, f.people.requester.id],
  );
  // The closing staff member authorized this other user's financial instruction.
  const transferBooking = await paidRefundBooking({
    ...f,
    people: { ...f.people, requester: f.people.admin },
  });
  await pool.query(
    "update public.bookings set status='completed',payout_status='paid' where id=$1",
    [transferBooking.b.id],
  );
  await pool.query(
    `insert into private.practitioner_transfers(id,booking_id,attempt_id,connect_id,authorized_by,platform_id,destination_id,payment_intent,amount,captured_amount,currency,status,source_charge,first_sent_at,provider_transfer_id,submitted_at)
    values($1,$2,$3,$4,$5,'acct_retention_platform','acct_retention_subject',$6,16000,17500,'eur','submitted','ch_retention',now(),'tr_retention',now())`,
    [
      randomUUID(),
      transferBooking.b.id,
      transferBooking.a.id,
      connect.id,
      f.people.requester.id,
      transferBooking.a.provider_object_id,
    ],
  );
  await pool.query(
    "insert into private.transfer_adjustments(transfer_id,recorded_by,previous_amount,cumulative_amount,currency) select id,$1,0,1000,'eur' from private.practitioner_transfers where authorized_by=$1",
    [f.people.requester.id],
  );
  await pool.query(
    "update private.practitioner_transfers set amount_reversed=1000 where authorized_by=$1",
    [f.people.requester.id],
  );
  const ip = randomUUID();
  budget("contact:ip:v1", ip);
  budget("contact:email:v1", f.people.requester.email);
  const c = await submitContact(
    {
      request_id: randomUUID(),
      name: "Unlinked guest",
      email: f.people.requester.email,
      topic: "other",
      message: "GUEST ORIGINAL PRIVATE",
      consent: true,
    },
    ip,
  );
  reference = c.reference;
  resources.push(reference);
  // Verified-mailbox fixture, separate from the profile sharing this address.
  secret = randomBytes(32).toString("hex");
  const proof = await one(
    pool,
    "insert into private.guest_support_challenges(request_id,request_hash,contact_id,consent_version,expires_at,verified_at,mail_status) values($1,repeat('a',64),$2,'privacy-test',now()+interval '10 minutes',now(),'accepted') returning id",
    [randomUUID(), reference],
  );
  await pool.query(
    "insert into private.guest_support_sessions(challenge_id,secret_hash,expires_at) values($1,$2,now()+interval '30 minutes')",
    [proof.id, createHash("sha256").update(secret).digest("hex")],
  );
  await pool.query(
    "insert into private.guest_support_preferences(contact_id,proof_id) values($1,$2)",
    [reference, proof.id],
  );
  const guestIp = randomUUID();
  budget("guest-support:reply-ip:v1", guestIp);
  budget("guest-support:reply-case:v1", reference);
  guest = await replyAsGuest(
    {
      reference,
      session_secret: secret,
      request_id: randomUUID(),
      body: "GUEST FOLLOWUP PRIVATE",
    },
    guestIp,
  );
  resources.push(guest.id);
  for (const [who, body] of [
    [actor(), "OWN STAFF CONTRIBUTION"],
    [admin(), "OTHER STAFF PRIVATE"],
  ] as const) {
    const r = await transaction(async (db) => {
      const c = await one(
        db,
        "select version from private.support_cases where id=$1",
        [reference],
      );
      const m = await replyAsStaff(db, reference, who, {
        request_id: randomUUID(),
        body,
        expected_version: c.version,
      });
      await db.query(
        "update private.guest_support_deliveries set next_attempt_at=now()+interval '1 day' where case_id=$1",
        [reference],
      );
      return m;
    });
    resources.push(r.id);
    if (who.id === actor().id) own = r;
    else other = r;
  }
  const q = await one(
    pool,
    "insert into private.guest_support_challenges(request_id,request_hash,contact_id,consent_version,expires_at,mail_status) values($1,repeat('a',64),$2,'privacy-test',now()+interval '10 minutes','failed') returning id,ops_revision",
    [randomUUID(), reference],
  );
  reviewId = randomUUID();
  resources.push(q.id, reviewId);
  await guestMailOperation("verification", q.id, actor(), {
    request_id: reviewId,
    expected_revision: q.ops_revision,
    action: "close",
    reason: "INTERNAL RECOVERY REASON PRIVATE",
  });
  update = await one(
    pool,
    "select d.* from private.guest_support_deliveries d join private.guest_support_messages m on m.event_id=d.event_id where m.id=$1",
    [own.id],
  );
}, 30000);
afterAll(async () => {
  if (f) {
    for (const d of await rows(
      pool,
      "select * from private.guest_support_deliveries where case_id=$1 and smtp_message_id is not null",
      [reference],
    )) {
      const e = await findLocalCapture(d);
      if (e.outcome === "matched") captures.add(e.capture_id);
    }
    await pool.query(
      "delete from private.guest_mail_operations where actor_id=any($1::uuid[])",
      [[f.people.requester.id, f.people.admin.id]],
    );
    await pool.query(
      "delete from private.deletion_requests where user_id=any($1::uuid[])",
      [[f.people.requester.id, f.people.admin.id]],
    );
    await pool.query("delete from private.support_contacts where id=$1", [
      reference,
    ]);
    await pool.query(
      "delete from private.connect_operations where actor_id=$1",
      [f.people.requester.id],
    );
    await pool.query(
      "delete from private.transfer_adjustments where recorded_by=$1",
      [f.people.requester.id],
    );
    await pool.query(
      "delete from private.practitioner_transfers where authorized_by=$1",
      [f.people.requester.id],
    );
    await pool.query("delete from private.connect_accounts where user_id=$1", [
      f.people.practitioner.id,
    ]);
    await cleanupRefundFixture(f, { resources });
    await pool.query(
      "delete from private.rate_limit_buckets where key_hash=any($1::text[])",
      [keys],
    );
    await deleteLocalCaptures(captures);
  }
  await runtime.end();
  await pool.end();
}, 30000);
it("exports only own staff text and safe own recovery receipts, never guest rows matched by email", async () => {
  const x = JSON.parse((await buildAccountExport(runtime, actor().id)).payload);
  expect(x.sections.authored_guest_replies).toEqual([
    {
      id: own.id,
      case_id: reference,
      body: "OWN STAFF CONTRIBUTION",
      created_at: expect.any(String),
      content_removed_at: null,
    },
  ]);
  expect(x.sections.guest_email_review_receipts).toEqual([
    {
      request_id: reviewId,
      kind: "verification",
      delivery_id: expect.any(String),
      action: "close",
      outcome: "closed",
      created_at: expect.any(String),
    },
  ]);
  expect(x.sections.support_cases).toEqual([]);
  for (const text of [
    "GUEST ORIGINAL PRIVATE",
    "GUEST FOLLOWUP PRIVATE",
    "OTHER STAFF PRIVATE",
    "INTERNAL RECOVERY REASON PRIVATE",
    secret,
    "request_hash",
    "guest_session_id",
  ])
    expect(JSON.stringify(x)).not.toContain(text);
  const y = JSON.parse(
    (await buildAccountExport(runtime, f.people.practitioner.id)).payload,
  );
  expect(y.sections.authored_guest_replies).toEqual([]);
  expect(y.sections.guest_email_review_receipts).toEqual([]);
});
it("enforces whole-archive bounds for the newly exported contributions", async () => {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query(
      "insert into private.guest_support_messages(id,case_id,author_kind,author_id,request_id,body,request_hash,event_id) select gen_random_uuid(),$1,'staff',$2,gen_random_uuid(),'Bulk privacy fixture',repeat('a',64),gen_random_uuid() from generate_series(1,5001)",
      [reference, f.people.practitioner.id],
    );
    await expect(
      buildAccountExport(db, f.people.practitioner.id),
    ).rejects.toMatchObject({ status: 413 });
  } finally {
    await db.query("rollback");
    db.release();
  }
});
it("prepares and downloads own archive through HTTP and denies a different account", async () => {
  const r = await http("/me/exports", f.people.requester, {
    request_key: randomUUID(),
    password,
  });
  expect(r.status).toBe(201);
  resources.push(r.data.id);
  const d = await http(
    `/me/exports/${r.data.id}/download`,
    f.people.requester,
    { password },
  );
  expect(d.status).toBe(200);
  expect(d.data.sections.authored_guest_replies[0].id).toBe(own.id);
  expect(
    (
      await http(`/me/exports/${r.data.id}/download`, f.people.practitioner, {
        password,
      })
    ).status,
  ).toBe(404);
});
it("serializes a runtime staff insert against closure and rejects the stale writer", async () => {
  const lock = await pool.connect();
  let write: Promise<any> | undefined;
  try {
    await lock.query("begin");
    const pid = (await one(lock, "select pg_backend_pid() id")).id;
    await lock.query(
      "update public.profiles set account_state='closing' where id=$1",
      [f.people.practitioner.id],
    );
    write = runtime
      .query(
        "insert into private.guest_support_messages(id,case_id,author_kind,author_id,request_id,body,request_hash,event_id) values($1,$2,'staff',$3,$4,'STALE STAFF WRITE',repeat('a',64),$5)",
        [
          randomUUID(),
          reference,
          f.people.practitioner.id,
          randomUUID(),
          randomUUID(),
        ],
      )
      .then(
        () => ({ ok: true }),
        (e) => ({ code: e.code }),
      );
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select pid from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
            [pid],
          )),
      )
      .toBe(true);
    await lock.query("commit");
    expect(await write).toEqual({ code: "23514" });
  } finally {
    await lock.query("rollback");
    lock.release();
    if (write) await write;
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [f.people.practitioner.id],
    );
  }
});
it("keeps content and completion atomic on failure, then closes through real HTTP/Auth worker with declared retained counts", async () => {
  const r = await http("/me/deletion", f.people.requester, {
    password,
    acknowledge: true,
  });
  expect(r.status).toBe(201);
  closureId = r.data.id;
  resources.push(closureId);
  const review = await http(
    `/admin/deletion-requests/${closureId}/review`,
    f.people.admin,
    {
      version: r.data.version,
      status: "ready",
      public_note: "Synthetic review; read retained records.",
      internal_note: "Synthetic privacy test",
      review_in_days: 7,
      acknowledge_retention: true,
    },
  );
  expect(review.status).toBe(200);
  const current = await one(
    pool,
    "select version from private.deletion_requests where id=$1",
    [closureId],
  );
  const constraint = "test_guest_closure_" + randomUUID().replaceAll("-", "");
  await pool.query(
    `alter table private.outbox add constraint ${constraint} check(not(event_type='account.closed' and resource_id='${closureId}'::uuid)) not valid`,
  );
  try {
    expect(
      (
        await http(`/me/deletion/${closureId}/confirm`, f.people.requester, {
          password,
          version: current.version,
          acknowledge_retention: true,
          confirmation: "CLOSE",
        })
      ).status,
    ).toBe(202);
    await expect
      .poll(
        async () => {
          const c = await one(
            pool,
            "select status,auth_completed_at,error_code from private.account_closures where request_id=$1",
            [closureId],
          );
          return !!(
            c.auth_completed_at &&
            c.status === "queued" &&
            c.error_code
          );
        },
        { timeout: 15000 },
      )
      .toBe(true);
    expect(
      await one(
        pool,
        "select body,content_removed_at from private.guest_support_messages where id=$1",
        [own.id],
      ),
    ).toEqual({ body: "OWN STAFF CONTRIBUTION", content_removed_at: null });
    expect(
      (
        await one(pool, "select deleted_at from auth.users where id=$1", [
          actor().id,
        ])
      ).deleted_at,
    ).toBeTruthy();
  } finally {
    await pool.query(
      `alter table private.outbox drop constraint ${constraint}`,
    );
  }
  await pool.query(
    "update private.account_closures set next_attempt_at=clock_timestamp() where request_id=$1",
    [closureId],
  );
  await processAccountClosures();
  await expect
    .poll(
      async () =>
        (
          await one(
            pool,
            "select status from private.account_closures where request_id=$1",
            [closureId],
          )
        ).status,
      { timeout: 15000 },
    )
    .toBe("completed");
  const m = await one(
    pool,
    "select body,request_hash,content_removed_at from private.guest_support_messages where id=$1",
    [own.id],
  );
  expect(m).toEqual({
    body: "[Reply removed: account closed]",
    request_hash: null,
    content_removed_at: expect.any(Date),
  });
  const c = await one(
    pool,
    "select retention_report from private.account_closures where request_id=$1",
    [closureId],
  );
  expect(c.retention_report).toMatchObject({
    guest_reply_receipts: 1,
    guest_reply_texts_removed: 1,
    guest_email_review_receipts: 1,
    payout_account_review_receipts: 1,
    practitioner_transfer_authorizations: 1,
    practitioner_transfer_records: 1,
    transfer_reversal_records: 1,
    bank_payout_records: 0,
    bank_payout_transition_records: 0,
    security_activity_reports: 0,
    review_required: true,
    policy_approved_for_launch: false,
  });
  expect(
    (
      await one(
        pool,
        "select reason from private.guest_mail_operations where request_id=$1",
        [reviewId],
      )
    ).reason,
  ).toBe("INTERNAL RECOVERY REASON PRIVATE");
  expect(
    (
      await one(
        pool,
        "select body from private.guest_support_messages where id=$1",
        [other.id],
      )
    ).body,
  ).toBe("OTHER STAFF PRIVATE");
  expect(
    (
      await http("/me/exports", f.people.requester, {
        request_key: randomUUID(),
        password,
      })
    ).status,
  ).toBe(401);
  expect(
    await rows(
      pool,
      "select id from private.account_exports where user_id=$1",
      [actor().id],
    ),
  ).toHaveLength(0);
}, 45000);
it("preserves verified guest access and history without linking same-address account closure", async () => {
  const r = await readGuestSupport({ reference, session_secret: secret });
  expect(r.messages.items.find((x: any) => x.id === own.id).body).toBe(
    "[Reply removed: account closed]",
  );
  expect(r.messages.items.find((x: any) => x.id === guest.id).body).toBe(
    "GUEST FOLLOWUP PRIVATE",
  );
  expect(
    await one(
      pool,
      "select email,message from private.support_contacts where id=$1",
      [reference],
    ),
  ).toEqual({
    email: f.people.requester.email,
    message: "GUEST ORIGINAL PRIVATE",
  });
  const history = await readGuestMessages(runtime, reference, admin().id);
  expect(history.total).toBe(3);
});
it("suppresses removed-reply email and notice at current visibility boundary", async () => {
  expect(await guestUpdateContext(runtime, update.id)).toBeFalsy();
  const event = await one(
    pool,
    "select e.* from private.outbox e join private.guest_support_messages m on m.event_id=e.id where m.id=$1",
    [own.id],
  );
  expect(await guestMessageContext(runtime, event, admin().id)).toBeNull();
  expect(
    (
      await one(
        runtime,
        "select private.can_read_guest_support_notice($1,$2) allowed",
        [event.id, admin().id],
      )
    ).allowed,
  ).toBe(false);
  const claimToken = randomUUID();
  await pool.query(
    "update private.guest_support_deliveries set status='sending',claim_token=$2,attempts=1,lease_expires_at=now()+interval '60 seconds' where id=$1",
    [update.id, claimToken],
  );
  let sends = 0;
  await deliverGuestUpdate(
    { id: update.id, claim_token: claimToken, attempts: 1 },
    async () => {
      sends++;
    },
  );
  expect(sends).toBe(0);
  expect(
    (
      await one(
        pool,
        "select status from private.guest_support_deliveries where id=$1",
        [update.id],
      )
    ).status,
  ).toBe("suppressed");
});
it("prevents closed actors repopulating staff replies or operation receipts and keeps tombstones runtime-immutable", async () => {
  const connect = await one(
    pool,
    "select id from private.connect_accounts where user_id=$1",
    [f.people.practitioner.id],
  );
  await expect(
    runtime.query(
      "insert into private.connect_operations(request_id,connect_id,actor_id,request_hash,action,reason,outcome) values($1,$2,$3,repeat('a',64),'retry','configuration_corrected','retried')",
      [randomUUID(), connect.id, actor().id],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    runtime.query(
      "insert into private.guest_support_messages(id,case_id,author_kind,author_id,request_id,body,request_hash,event_id) values($1,$2,'staff',$3,$4,'REPOPULATED',repeat('a',64),$5)",
      [randomUUID(), reference, actor().id, randomUUID(), randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    runtime.query(
      "insert into private.guest_mail_operations(request_id,kind,delivery_id,actor_id,request_hash,action,reason,outcome) values($1,'verification',$2,$3,repeat('a',64),'close','REPOPULATED REASON','closed')",
      [randomUUID(), randomUUID(), actor().id],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    runtime.query(
      "update private.guest_support_messages set body='REPOPULATED' where id=$1",
      [own.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query(
      "delete from private.guest_mail_operations where request_id=$1",
      [reviewId],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});
