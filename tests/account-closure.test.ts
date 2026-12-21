import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import fs from "node:fs";
import { parse } from "dotenv";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  processAccountClosures,
  processClaimedClosure,
  claimAccountClosure,
  closureContext,
  purgeClosureAddresses,
} from "../apps/api/src/account-closure.ts";
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { deletionHolds } from "../apps/api/src/deletion-requests.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { totp } from "./helpers/totp.ts";
import { changeSupportCase } from "../apps/api/src/support-cases.ts";
const password = localDemoPassword(),
  users: string[] = [],
  jobs: string[] = [],
  orgs: string[] = [],
  threads: string[] = [],
  requests: string[] = [],
  storage: string[] = [];
const runtime = new pg.Pool({
  connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
  max: 2,
});
let reviewer: any;
const retainedCaptureIDs = new Set<string>();
async function account(admin = false) {
  const email = `closure-${randomUUID()}@example.test`,
    a = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { private_note: "AUTH PRIVATE NOTE" },
    });
  expect(a.error).toBeNull();
  const id = a.data.user!.id;
  users.push(id);
  await pool.query(
    "insert into public.profiles(id,email,full_name,is_admin,bio) values($1,$2,'PRIVATE FULL NAME',$3,'PRIVATE BIO')",
    [id, email, admin],
  );
  const client = createAuthClient(),
    l = await client.auth.signInWithPassword({ email, password });
  expect(l.error).toBeNull();
  const base = {
    id,
    email,
    token: l.data.session!.access_token,
    refresh: l.data.session!.refresh_token,
  };
  if (!admin) return base;
  const f = await client.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Closure QA",
  });
  expect(f.error).toBeNull();
  const v = await client.auth.mfa.challengeAndVerify({
    factorId: f.data!.id,
    code: totp(f.data!.totp.secret),
  });
  expect(v.error).toBeNull();
  return { ...base, passwordToken: base.token, token: v.data!.access_token };
}
async function call(path: string, u: any, method = "POST", body: any = {}) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(u ? { Authorization: `Bearer ${u.token}` } : {}),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function request(u: any) {
  const r = await call("/me/deletion", u, "POST", {
    password,
    acknowledge: true,
  });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  requests.push(r.data.id);
  return r.data;
}
async function ready(r: any) {
  const v = await call(
    `/admin/deletion-requests/${r.id}/review`,
    reviewer,
    "POST",
    {
      version: r.version,
      status: "ready",
      public_note: "Read the retention notice and confirm closure.",
      internal_note: "LOCAL QA REVIEW ONLY",
      review_in_days: 7,
      acknowledge_retention: true,
    },
  );
  expect(v.status, JSON.stringify(v.data)).toBe(200);
  return one(pool, "select * from private.deletion_requests where id=$1", [
    r.id,
  ]);
}
const confirm = (u: any, r: any, extra: any = {}) =>
  call(`/me/deletion/${r.id}/confirm`, u, "POST", {
    password,
    version: r.version,
    acknowledge_retention: true,
    confirmation: "CLOSE",
    ...extra,
  });
async function claimed(u: any, attempts = 1) {
  return transaction(async (db) => {
    const r = await one(
      db,
      "insert into private.deletion_requests(user_id,status,retention_policy) values($1,'closing','local-provisional-v1') returning id",
      [u.id],
    );
    requests.push(r.id);
    const c = await one(
      db,
      "insert into private.account_closures(request_id,user_id,receipt_email,status,attempts,claim_token,lease_expires_at) values($1,$2,$3,'running',$4,$5,clock_timestamp()+interval '60 seconds') returning *",
      [r.id, u.id, u.email, attempts, randomUUID()],
    );
    await db.query("select private.freeze_closing_account($1,$2)", [
      r.id,
      u.id,
    ]);
    return c;
  });
}
async function fixture(
  owner: any,
  payer = owner,
  practitioner?: any,
  status = "closed",
) {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,status,starts_at,ends_at,arrival_at) values($1,$2,'Closure boundary fixture','Rugby','Dublin','Local ground',$3,now()-interval '5 days',now()-interval '4 days',now()-interval '6 days') returning *",
    [owner.id, payer.id, status],
  );
  jobs.push(j.id);
  let booking: any;
  if (practitioner) {
    const q = await one(
      pool,
      "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,15000,'Practitioner','accepted',1) returning id",
      [j.id, practitioner.id],
    );
    booking = await one(
      pool,
      "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,fee,starts_at,ends_at,status,payment_status,payout_status) values($1,$2,$3,$4,$5,15000,now()-interval '5 days',now()-interval '4 days','completed','paid','paid') returning *",
      [j.id, q.id, owner.id, practitioner.id, payer.id],
    );
  }
  return { j, booking };
}
async function team(owner: any, member: any) {
  const o = await one(
    pool,
    "insert into public.organisations(name,county) values('Closure QA team','Dublin') returning id",
  );
  orgs.push(o.id);
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner'),($1,$3,'finance')",
    [o.id, owner.id, member.id],
  );
  return o.id;
}
async function waitsOn(pid: number) {
  await expect
    .poll(
      async () =>
        (
          await rows(
            pool,
            "select pid from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
            [pid],
          )
        ).length,
      { timeout: 5000 },
    )
    .toBeGreaterThan(0);
}
async function completed(uid: string) {
  await expect
    .poll(
      async () =>
        (
          await one(
            pool,
            "select account_state from public.profiles where id=$1",
            [uid],
          )
        )?.account_state,
      { timeout: 15000, interval: 100 },
    )
    .toBe("closed");
}
beforeAll(() => waitForSharedIPBudget({ api: 170, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  reviewer = await account(true);
}, 30000);
afterAll(async () => {
  const es = (
      await rows(
        pool,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) or recipient_ids && $2::uuid[]",
        [requests, users],
      )
    ).map((e) => e.id),
    caps = new Set<string>(retainedCaptureIDs);
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[])",
    [es],
  ))
    if (d.smtp_message_id) {
      const e = await findLocalCapture(d);
      if (e.outcome === "matched") caps.add(e.capture_id);
    }
  await transaction(async (db) => {
    await db.query(
      "select id from private.outbox where id=any($1::uuid[]) for update",
      [es],
    );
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
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [users, requests],
    );
    for (const t of ["messages", "conversation_members"])
      await db.query(
        `delete from public.${t} where conversation_id=any($1::uuid[])`,
        [threads],
      );
    await db.query(
      "delete from public.conversations where id=any($1::uuid[])",
      [threads],
    );
    for (const t of ["cases", "reviews", "reschedule_requests"])
      await db.query(
        `delete from public.${t} where booking_id in(select id from public.bookings where job_id=any($1::uuid[]))`,
        [jobs],
      );
    await db.query(
      "delete from public.cases where reporter_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from public.payments where job_id=any($1::uuid[]) or booking_id in(select id from public.bookings where job_id=any($1::uuid[]))",
      [jobs],
    );
    await db.query("delete from public.bookings where job_id=any($1::uuid[])", [
      jobs,
    ]);
    for (const t of ["quotes", "applications"])
      await db.query(`delete from public.${t} where job_id=any($1::uuid[])`, [
        jobs,
      ]);
    await db.query(
      "delete from private.payer_requests where job_id=any($1::uuid[])",
      [jobs],
    );
    await db.query(
      "delete from private.ownership_requests where organisation_id=any($1::uuid[])",
      [orgs],
    );
    await db.query(
      "delete from public.organisation_invites where organisation_id=any($1::uuid[])",
      [orgs],
    );
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    await db.query(
      "delete from public.organisations where id=any($1::uuid[])",
      [orgs],
    );
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from private.deletion_requests where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from private.device_tokens where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from private.auth_email_jobs where user_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  if (storage.length)
    await authAdmin.storage.from("credentials").remove(storage);
  await deleteLocalCaptures(caps);
  await runtime.end();
}, 30000);
describe("Account closure with explicit retained-record boundary", () => {
  it("rechecks support assignment after closure approval and permits closure after handover", async () => {
    const u = await account(true),
      requester = await account();
    const c = await one(
      pool,
      "insert into public.conversations(kind) values('support') returning id",
    );
    threads.push(c.id);
    await pool.query(
      "insert into private.support_cases(id,conversation_id,requester_id) values($1,$1,$2)",
      [c.id, requester.id],
    );
    const r = await ready(await request(u));
    const actor = { ...reviewer, is_admin: true, mfa_verified: true };
    await transaction((db) =>
      changeSupportCase(db, c.id, actor, {
        action: "assign",
        assigned_to: u.id,
        expected_version: 1,
        reason: "New support duty after the closure review",
      }),
    );
    expect((await confirm(u, r)).status).toBe(409);
    expect(
      (
        await one(
          pool,
          "select account_state from public.profiles where id=$1",
          [u.id],
        )
      ).account_state,
    ).toBe("active");
    await transaction((db) =>
      changeSupportCase(db, c.id, actor, {
        action: "assign",
        assigned_to: reviewer.id,
        expected_version: 2,
        reason: "Handover responsibility before account closure",
      }),
    );
    expect((await confirm(u, r)).status).toBe(202);
    await completed(u.id);
    await expect(
      transaction((db) =>
        changeSupportCase(db, c.id, actor, {
          action: "assign",
          assigned_to: u.id,
          expected_version: 3,
          reason: "Cannot assign new work to a closed administrator",
        }),
      ),
    ).rejects.toThrow("Choose an active support team member");
    await transaction((db) =>
      changeSupportCase(db, c.id, actor, {
        action: "status",
        status: "resolved",
        expected_version: 3,
        reason: "Complete the disposable support handover fixture",
      }),
    );
  });
  it("blocks new personal state and consent after freeze while allowing consent revocation", async () => {
    const u = await account(),
      other = await account(),
      org = await team(other, u),
      { j, booking: b } = await fixture(other, other, u);
    const c = await one(
      pool,
      "insert into public.conversations(kind) values('support') returning id",
    );
    threads.push(c.id);
    const invite = await one(
      pool,
      "insert into public.organisation_invites(organisation_id,invitee_id,invitee_email,inviter_id,role) values($1,$2,$3,$4,'finance') returning id",
      [org, u.id, u.email, other.id],
    );
    const payer = await one(
      pool,
      "insert into private.payer_requests(job_id,proposer_id,proposed_payer_id,previous_payer_id,job_version,expires_at) values($1,$2,$3,$2,1,now()+interval '1 day') returning id",
      [j.id, other.id, u.id],
    );
    const handover = await one(
      pool,
      "insert into private.ownership_requests(organisation_id,proposer_id,target_id,proposer_revision,target_revision,expires_at) values($1,$2,$3,gen_random_uuid(),gen_random_uuid(),now()+interval '1 day') returning id",
      [org, other.id, u.id],
    );
    await claimed(u);
    const attempts: [string, unknown[]][] = [
      [
        "insert into public.saved_jobs(user_id,job_id) values($1,$2)",
        [u.id, j.id],
      ],
      [
        "insert into public.conversation_members(conversation_id,user_id) values($1,$2)",
        [c.id, u.id],
      ],
      [
        "insert into public.cases(reporter_id,category,description) values($1,'dispute','Private stale action')",
        [u.id],
      ],
      [
        "insert into public.reviews(booking_id,author_id,practitioner_id,rating,body) values($1,$2,$3,5,'Private stale review')",
        [b.id, u.id, other.id],
      ],
      [
        "insert into public.reschedule_requests(booking_id,proposer_id,starts_at,ends_at) values($1,$2,now()+interval '1 day',now()+interval '2 days')",
        [b.id, u.id],
      ],
      [
        "insert into private.account_exports(user_id,request_key,payload,sha256,size_bytes) values($1,gen_random_uuid(),'private',repeat('a',64),7)",
        [u.id],
      ],
      ["insert into private.deletion_requests(user_id) values($1)", [u.id]],
      [
        "update public.organisation_invites set generation=generation+1 where id=$1",
        [invite.id],
      ],
      [
        "update public.organisation_invites set status='accepted',responded_at=now() where id=$1",
        [invite.id],
      ],
      [
        "update private.payer_requests set status='accepted',responded_at=now() where id=$1",
        [payer.id],
      ],
      [
        "update private.ownership_requests set status='accepted',responded_at=now() where id=$1",
        [handover.id],
      ],
    ];
    for (const [sql, args] of attempts)
      await expect(runtime.query(sql, args), sql).rejects.toMatchObject({
        code: "23514",
        message: "Account closure prevents this change",
      });
    await runtime.query(
      "update public.organisation_invites set status='revoked',responded_at=now() where id=$1",
      [invite.id],
    );
    await runtime.query(
      "update private.payer_requests set status='cancelled',responded_at=now() where id=$1",
      [payer.id],
    );
    await runtime.query(
      "update private.ownership_requests set status='revoked',responded_at=now() where id=$1",
      [handover.id],
    );
    expect(
      (
        await one(
          pool,
          "select account_state from public.profiles where id=$1",
          [u.id],
        )
      ).account_state,
    ).toBe("closing");
  });
  it("sees a newly committed payer consent when its writer wins the closure race", async () => {
    const u = await account(),
      other = await account(),
      { j } = await fixture(other, other, undefined, "open"),
      r = await ready(await request(u));
    const db = await runtime.connect();
    let closing: ReturnType<typeof confirm> | undefined;
    try {
      await db.query("begin");
      const pid = (await db.query("select pg_backend_pid() pid")).rows[0].pid;
      await db.query(
        "insert into private.payer_requests(job_id,proposer_id,proposed_payer_id,previous_payer_id,job_version,expires_at) values($1,$2,$3,$2,1,now()+interval '1 day')",
        [j.id, other.id, u.id],
      );
      closing = confirm(u, r);
      await waitsOn(pid);
      await db.query("commit");
      expect((await closing).status).toBe(409);
      expect((await call("/me", u, "GET")).status).toBe(200);
      expect(
        (await deletionHolds(pool, u.id)).counts.pending_payer_consents,
      ).toBe(1);
    } finally {
      await db.query("rollback");
      db.release();
      if (closing) await closing;
    }
  });
  it("rejects a stale consent insert when account freeze wins the race", async () => {
    const u = await account(),
      other = await account(),
      { j } = await fixture(other),
      db = await pool.connect();
    let write: Promise<any> | undefined;
    try {
      await db.query("begin");
      const pid = (await db.query("select pg_backend_pid() pid")).rows[0].pid;
      const r = (
        await db.query(
          "insert into private.deletion_requests(user_id,status) values($1,'closing') returning id",
          [u.id],
        )
      ).rows[0];
      requests.push(r.id);
      await db.query(
        "insert into private.account_closures(request_id,user_id,status,claim_token,lease_expires_at) values($1,$2,'running',gen_random_uuid(),now()+interval '1 hour')",
        [r.id, u.id],
      );
      await db.query("select private.freeze_closing_account($1,$2)", [
        r.id,
        u.id,
      ]);
      write = runtime
        .query(
          "insert into private.payer_requests(job_id,proposer_id,proposed_payer_id,previous_payer_id,job_version,expires_at) values($1,$2,$3,$2,1,now()+interval '1 day')",
          [j.id, other.id, u.id],
        )
        .then(
          () => ({ ok: true }),
          (e) => ({ code: e.code }),
        );
      await waitsOn(pid);
      await db.query("commit");
      expect(await write).toEqual({ code: "23514" });
      expect(
        await rows(
          pool,
          "select id from private.payer_requests where job_id=$1",
          [j.id],
        ),
      ).toHaveLength(0);
    } finally {
      await db.query("rollback");
      db.release();
      if (write) await write;
    }
  });
  it("holds an assigned open-fixture payer until a new payer accepts responsibility", async () => {
    const u = await account(),
      other = await account(),
      org = await team(other, u),
      { j } = await fixture(other, u, undefined, "open");
    await pool.query(
      "update public.jobs set organisation_id=$2,starts_at=now()+interval '5 days',ends_at=now()+interval '6 days',arrival_at=now()+interval '4 days' where id=$1",
      [j.id, org],
    );
    const r = await request(u);
    expect(
      (await deletionHolds(pool, u.id)).counts.assigned_fixture_payments,
    ).toBe(1);
    const rejected = await call(
      `/admin/deletion-requests/${r.id}/review`,
      reviewer,
      "POST",
      {
        version: r.version,
        status: "ready",
        public_note: "Synthetic review must be held",
        internal_note: "Outstanding payer obligation",
        review_in_days: 7,
        acknowledge_retention: true,
      },
    );
    expect(rejected.status).toBe(409);
    const proposed = await call(`/jobs/${j.id}/payer-requests`, other, "POST", {
      payer_id: other.id,
      job_version: 1,
    });
    expect(proposed.status, JSON.stringify(proposed.data)).toBe(201);
    expect(
      (
        await call(
          `/payer-requests/${proposed.data.id}/respond`,
          other,
          "POST",
          { accept: true, job_version: 1 },
        )
      ).status,
    ).toBe(200);
    expect(
      (await deletionHolds(pool, u.id)).counts.assigned_fixture_payments,
    ).toBe(0);
    expect((await ready(r)).status).toBe("ready");
  });
  it("keeps historical case resolution and moderation available without reviving a closed participant", async () => {
    const u = await account(),
      other = await account(),
      { j, booking: b } = await fixture(u, u, other),
      r = await ready(await request(u));
    expect((await confirm(u, r)).status).toBe(202);
    await completed(u.id);
    const opened = await call(`/bookings/${b.id}/cases`, other, "POST", {
      category: "dispute",
      description: "Historical synthetic booking requires review",
    });
    expect(opened.status, JSON.stringify(opened.data)).toBe(200);
    const c = await one(
      pool,
      "select id from public.cases where booking_id=$1",
      [b.id],
    );
    expect(
      (
        await call(`/admin/cases/${c.id}`, reviewer, "POST", {
          action: "resume",
          resolution: "Cannot resume a closed participant booking",
        })
      ).status,
    ).toBe(409);
    const resolved = await call(`/admin/cases/${c.id}`, reviewer, "POST", {
      action: "cancel_refund",
      resolution: "Synthetic settlement resolution only",
    });
    expect(resolved.status, JSON.stringify(resolved.data)).toBe(200);
    expect(
      (await one(pool, "select status from public.cases where id=$1", [c.id]))
        .status,
    ).toBe("resolved");
    expect(
      (
        await one(
          pool,
          "select payment_status from public.bookings where id=$1",
          [b.id],
        )
      ).payment_status,
    ).toBe("refunded");
    const removed = await call(`/admin/jobs/${j.id}/remove`, reviewer, "POST", {
      reason: "Remove retained synthetic historical listing",
    });
    expect(removed.status, JSON.stringify(removed.data)).toBe(200);
    for (const sql of [
      "update public.jobs set description='Repopulated private text' where id=$1",
      "update public.jobs set status='open' where id=$1",
      "update public.jobs set removed_at=null,removed_by=null,removal_reason=null where id=$1",
    ])
      await expect(runtime.query(sql, [j.id])).rejects.toMatchObject({
        code: "23514",
      });
    for (const path of ["/admin/users", "/admin/directory?account=" + u.id]) {
      const listed = await call(path, reviewer, "GET");
      expect(listed.status).toBe(200);
      const entries = Array.isArray(listed.data)
        ? listed.data
        : listed.data.items;
      expect(entries.find((x: any) => x.id === u.id)).toMatchObject({
        account_state: "closed",
      });
    }
    expect((await call("/me", u, "GET")).status).toBe(401);
  });

  it("expires ready confirmation and holds the last active platform administrator", async () => {
    const u = await account(),
      r = await ready(await request(u));
    await pool.query(
      "update private.deletion_requests set ready_until=clock_timestamp()-interval '1 second' where id=$1",
      [r.id],
    );
    expect((await confirm(u, r)).status).toBe(409);
    expect(
      await closureContext(
        pool,
        {
          event_type: "account.closure_ready",
          resource_id: r.id,
          metadata: { version: r.version },
        },
        u.id,
      ),
    ).toBeNull();
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query(
        "update public.profiles set is_admin=false where is_admin and id<>$1",
        [reviewer.id],
      );
      expect((await deletionHolds(db, reviewer.id)).counts.platform_admin).toBe(
        1,
      );
      await db.query("update public.profiles set is_admin=true where id=$1", [
        u.id,
      ]);
      expect((await deletionHolds(db, reviewer.id)).counts.platform_admin).toBe(
        0,
      );
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
  it("waits for notification fanout before taking the closing profile lock", async () => {
    const u = await account(),
      c = await claimed(u);
    const e = await one(
      pool,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('account.closure_started','deletion_request',$1,$2,now()) returning id",
      [c.request_id, [u.id]],
    );
    const db = await pool.connect();
    let work: Promise<void> | undefined;
    try {
      await db.query("begin");
      await db.query("set local statement_timeout='3s'");
      await db.query("select id from private.outbox where id=$1 for update", [
        e.id,
      ]);
      work = processClaimedClosure(c);
      await expect
        .poll(
          async () =>
            !!(
              await one(
                pool,
                "select auth_completed_at from private.account_closures where request_id=$1",
                [c.request_id],
              )
            )?.auth_completed_at,
          { timeout: 5000 },
        )
        .toBe(true);
      await db.query(
        "insert into public.notifications(user_id,event_id,title,body,href,category) values($1,$2,'Closure status','Synthetic fanout','/support','essential')",
        [u.id, e.id],
      );
      await db.query("commit");
      await work;
      await completed(u.id);
    } finally {
      await db.query("rollback");
      db.release();
      if (work) await work;
    }
  });
  it("requires current ready review, own password and retention acknowledgement, then rechecks new obligations", async () => {
    const u = await account(),
      other = await account(),
      r = await request(u);
    expect((await confirm(u, r)).status).toBe(409);
    expect((await confirm(other, r)).status).toBe(404);
    expect((await confirm(null, r)).status).toBe(401);
    const approved = await ready(r);
    expect((await confirm(u, approved, { password: "wrong" })).status).toBe(
      403,
    );
    expect(
      (await confirm(u, approved, { acknowledge_retention: false })).status,
    ).toBe(400);
    const j = await one(
      pool,
      "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,ends_at,arrival_at) values($1,$1,'Closure responsibility','Rugby','Dublin','Ground',now()+interval '5 days',now()+interval '5 days 2 hours',now()+interval '4 days 23 hours') returning id",
      [u.id],
    );
    jobs.push(j.id);
    expect((await confirm(u, approved)).status).toBe(409);
    expect((await call("/me", u, "GET")).status).toBe(200);
    expect(
      (
        await call(
          `/admin/deletion-requests/${r.id}/review`,
          { token: reviewer.passwordToken },
          "POST",
          {},
        )
      ).status,
    ).toBe(403);
  });
  it("closes through the real API/Auth/Storage worker while preserving a declared financial history and rejecting old sessions", async () => {
    const u = await account(),
      other = await account();
    const j = await one(
      pool,
      "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,status,starts_at,ends_at,arrival_at,contact_name,contact_phone) values($1,$1,'Historical fixture','Rugby','Dublin','Historic venue','closed',now()-interval '5 days',now()-interval '5 days'+interval '2 hours',now()-interval '5 days 1 hour','PRIVATE CONTACT','PRIVATE PHONE') returning id",
      [u.id],
    );
    jobs.push(j.id);
    const q = await one(
      pool,
      "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,15000,'Practitioner','accepted',1) returning id",
      [j.id, other.id],
    );
    const b = await one(
      pool,
      "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,fee,starts_at,ends_at,status,payment_status,payout_status) values($1,$2,$3,$4,$3,15000,now()-interval '5 days',now()-interval '5 days'+interval '2 hours','completed','paid','paid') returning id",
      [j.id, q.id, u.id, other.id],
    );
    await pool.query(
      "insert into public.payments(booking_id,payer_id,kind,amount,status,idempotency_key) values($1,$2,'fixture',16500,'succeeded',$3)",
      [b.id, u.id, randomUUID()],
    );
    const t = await one(
      pool,
      "insert into public.conversations(kind) values('support') returning id",
    );
    threads.push(t.id);
    await pool.query(
      "insert into private.support_cases(id,conversation_id,requester_id) values($1,$1,$2)",
      [t.id, u.id],
    );
    await transaction((db) =>
      changeSupportCase(
        db,
        t.id,
        { ...reviewer, is_admin: true, mfa_verified: true },
        {
          action: "status",
          status: "in_progress",
          expected_version: 1,
          reason: "Retained private administrator support audit",
        },
      ),
    );
    await pool.query(
      "insert into public.messages(conversation_id,author_id,client_message_id,body) values($1,$2,$3,'PRIVATE MESSAGE')",
      [t.id, u.id, randomUUID()],
    );
    const path = `${u.id}/${randomUUID()}`;
    storage.push(path);
    expect(
      (
        await authAdmin.storage
          .from("credentials")
          .upload(path, Buffer.from("%PDF-1.4\nsynthetic closure document"), {
            contentType: "application/pdf",
          })
      ).error,
    ).toBeNull();
    await pool.query(
      "insert into public.credentials(user_id,kind,label,storage_path) values($1,'insurance','PRIVATE DOCUMENT',$2)",
      [u.id, path],
    );
    await pool.query(
      "insert into private.profile_photos(user_id,content,content_hash,scanner_engine) values($1,decode('ff','hex'),repeat('a',64),'QA')",
      [u.id],
    );
    const pendingAuth = await transaction(async (db) => {
      const hash = randomUUID().replaceAll("-", "");
      await db.query("select private.enqueue_auth_email($1)", [
        {
          user: { id: u.id, email: u.email },
          email_data: {
            email_action_type: "recovery",
            token: "123456",
            token_hash: hash,
            redirect_to: "http://localhost:3008/reset-password",
          },
        },
      ]);
      await db.query("update auth.users set recovery_token=$2 where id=$1", [
        u.id,
        hash,
      ]);
      return one(
        db,
        "update private.auth_email_jobs set provider_scope='closure-fence-offline' where user_id=$1 returning id",
        [u.id],
      );
    });
    expect(
      (
        await one(
          pool,
          "select status from private.auth_email_deliveries where job_id=$1",
          [pendingAuth.id],
        )
      ).status,
    ).toBe("queued");
    const r = await ready(await request(u));
    const result = await confirm(u, r);
    expect(result.status, JSON.stringify(result.data)).toBe(202);
    expect(
      await one(
        pool,
        "select status,ciphertext,binding_digest,invalidated_reason from private.auth_email_deliveries where job_id=$1",
        [pendingAuth.id],
      ),
    ).toEqual({
      status: "suppressed",
      ciphertext: null,
      binding_digest: null,
      invalidated_reason: "account_unavailable",
    });

    expect((await call("/me", u, "GET")).status).toBe(401);
    expect(
      (
        await createAuthClient().auth.refreshSession({
          refresh_token: u.refresh,
        })
      ).error,
    ).toBeTruthy();
    await completed(u.id);
    const auth = await one(
      pool,
      "select deleted_at,encrypted_password,raw_user_meta_data from auth.users where id=$1",
      [u.id],
    );
    expect(auth.deleted_at).toBeTruthy();
    expect(auth.encrypted_password).toBeNull();
    expect(auth.raw_user_meta_data).toEqual({});
    expect(
      (
        await createAuthClient().auth.signInWithPassword({
          email: u.email,
          password,
        })
      ).error,
    ).toBeTruthy();
    const profile = await one(
      pool,
      "select * from public.profiles where id=$1",
      [u.id],
    );
    expect(profile.full_name).toBe("Closed account");
    expect(profile.email).not.toBe(u.email);
    expect(profile.bio).toBe("");
    expect(
      (await authAdmin.storage.from("credentials").list(u.id)).data,
    ).toEqual([]);
    expect(
      await rows(pool, "select id from public.credentials where user_id=$1", [
        u.id,
      ]),
    ).toHaveLength(0);
    expect(
      await rows(
        pool,
        "select user_id from private.profile_photos where user_id=$1",
        [u.id],
      ),
    ).toHaveLength(0);
    expect(
      (
        await one(pool, "select body from public.messages where author_id=$1", [
          u.id,
        ])
      )?.body,
    ).not.toContain("PRIVATE MESSAGE");
    expect(
      (
        await one(pool, "select contact_name from public.jobs where id=$1", [
          j.id,
        ])
      )?.contact_name,
    ).toBe("");
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where payer_id=$1",
          [u.id],
        )
      )?.n,
    ).toBe(1);
    expect(
      (
        await one(pool, "select full_name from public.profiles where id=$1", [
          other.id,
        ])
      )?.full_name,
    ).toBe("PRIVATE FULL NAME");
    const c = await one(
      pool,
      "select * from private.account_closures where request_id=$1",
      [r.id],
    );
    expect(c.retention_report).toMatchObject({
      review_required: true,
      policy_approved_for_launch: false,
      bookings: 1,
      support_cases: 1,
      support_audit_entries: 1,
    });
    expect(
      (
        await one(
          pool,
          "select status from private.support_cases where id=$1",
          [t.id],
        )
      ).status,
    ).toBe("in_progress");
    expect(
      (
        await one(
          pool,
          "select reason from private.support_case_transitions where case_id=$1",
          [t.id],
        )
      ).reason,
    ).toBe("Retained private administrator support audit");
    expect(
      (await call(`/support-cases/${t.id}/history`, u, "GET")).status,
    ).toBe(401);
    expect(
      (
        await call(`/admin/users/${u.id}/status`, reviewer, "POST", {
          suspended: false,
          reason: "Attempted closed account restore",
        })
      ).status,
    ).toBe(409);
    await expect(
      runtime.query(
        "update public.profiles set bio='REPOPULATED' where id=$1",
        [u.id],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      runtime.query(
        "insert into public.messages(conversation_id,author_id,client_message_id,body) values($1,$2,$3,'REPOPULATED')",
        [t.id, u.id, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    const closedEvent = await one(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='account.closed'",
      [r.id],
    );
    const captured = await waitForNotificationCapture(closedEvent.id, u.id);
    const ds = await rows(
      pool,
      "select d.*,n.body,n.href from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=$1 and e.event_type='account.closed' and d.channel='email'",
      [r.id],
    );
    expect(ds.length).toBeGreaterThanOrEqual(2);
    const mine = ds.find((d) => d.user_id === u.id);
    expect(mine?.smtp_recipient).toBe(u.email);
    expect(mine?.href).toBe("/support");
    expect(mine?.body).toContain("not complete erasure");
    retainedCaptureIDs.add(captured.captureId);
  }, 45000);
  it("keeps cleanup failed and login blocked on provider failure, then supports audited MFA-admin retry", async () => {
    const u = await account(),
      c = await claimed(u, 6),
      auth = vi.fn();
    await processClaimedClosure(c, {
      clearStorage: async () => {
        throw Error("SECRET PROVIDER DETAIL");
      },
      deleteAuth: auth,
    });
    expect(auth).not.toHaveBeenCalled();
    expect(
      await one(
        pool,
        "select status,error_code from private.account_closures where request_id=$1",
        [c.request_id],
      ),
    ).toEqual({ status: "failed", error_code: "cleanup_needs_retry" });
    expect((await call("/me", u, "GET")).status).toBe(401);
    expect(
      (
        await call(
          `/admin/deletion-requests/${c.request_id}/retry`,
          u,
          "POST",
          { reason: "Retry synthetic storage failure" },
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          `/admin/deletion-requests/${c.request_id}/retry`,
          reviewer,
          "POST",
          { reason: "Retry synthetic storage failure" },
        )
      ).status,
    ).toBe(200);
    await completed(u.id);
    expect(
      (
        await call(
          `/admin/deletion-requests/${c.request_id}/retry`,
          reviewer,
          "POST",
          { reason: "Do not repeat completed cleanup" },
        )
      ).status,
    ).toBe(409);
  });
  it("fences a stale or expired worker before side effects and after a delayed storage result", async () => {
    const u = await account(),
      c = await claimed(u),
      storage = vi.fn(async () => true),
      auth = vi.fn();
    await processClaimedClosure(
      { ...c, claim_token: randomUUID() },
      { clearStorage: storage, deleteAuth: auth },
    );
    expect(storage).not.toHaveBeenCalled();
    let release!: (v: boolean) => void;
    const slow = vi.fn(() => new Promise<boolean>((r) => (release = r)));
    const pending = processClaimedClosure(c, {
      clearStorage: slow,
      deleteAuth: auth,
    });
    await expect.poll(() => slow.mock.calls.length).toBe(1);
    const newer = randomUUID();
    await pool.query(
      "update private.account_closures set claim_token=$2 where request_id=$1",
      [c.request_id, newer],
    );
    release(true);
    await pending;
    expect(auth).not.toHaveBeenCalled();
    expect(
      (
        await one(
          pool,
          "select claim_token from private.account_closures where request_id=$1",
          [c.request_id],
        )
      )?.claim_token,
    ).toBe(newer);
  });
  it("rolls back application cleanup and completion event together after Auth has closed, then resumes safely", async () => {
    const u = await account(),
      c = await claimed(u),
      name = "qa_closure_" + randomUUID().replaceAll("-", "");
    await pool.query(
      `alter table private.outbox add constraint ${name} check(not(event_type='account.closed' and resource_id='${c.request_id}'::uuid)) not valid`,
    );
    try {
      await processClaimedClosure(c);
      expect(
        (
          await one(
            pool,
            "select account_state from public.profiles where id=$1",
            [u.id],
          )
        )?.account_state,
      ).toBe("closing");
      expect(
        (
          await one(pool, "select deleted_at from auth.users where id=$1", [
            u.id,
          ])
        )?.deleted_at,
      ).toBeTruthy();
      expect(
        (
          await one(
            pool,
            "select status from private.account_closures where request_id=$1",
            [c.request_id],
          )
        )?.status,
      ).toBe("queued");
    } finally {
      await pool.query(`alter table private.outbox drop constraint ${name}`);
    }
    await pool.query(
      "update private.account_closures set next_attempt_at=clock_timestamp() where request_id=$1",
      [c.request_id],
    );
    await processAccountClosures();
    await completed(u.id);
    expect(
      await rows(
        pool,
        "select id from private.outbox where event_type='account.closed' and resource_id=$1",
        [c.request_id],
      ),
    ).toHaveLength(1);
  });
  it("expires receipt addresses and SMTP recipient snapshots without inferring erasure of retained records", async () => {
    const u = await account(),
      requestRow = await ready(await request(u));
    expect((await confirm(u, requestRow)).status).toBe(202);
    await completed(u.id);
    const c = await one(
      pool,
      "select * from private.account_closures where status='completed' and request_id=$1",
      [requestRow.id],
    );
    const e = await one(
      pool,
      "select * from private.outbox where event_type='account.closed' and resource_id=$1",
      [c.request_id],
    );
    const captured = await waitForNotificationCapture(e.id, c.user_id);
    retainedCaptureIDs.add(captured.captureId);
    expect(await closureContext(pool, e, c.user_id)).toBeTruthy();
    expect(
      (
        await rows(
          pool,
          "select id from private.deliveries where user_id=$1 and smtp_recipient is not null",
          [c.user_id],
        )
      ).length,
    ).toBeGreaterThan(0);
    await pool.query(
      "update private.account_closures set receipt_expires_at=now()-interval '1 second' where request_id=$1",
      [c.request_id],
    );
    expect(await closureContext(pool, e, c.user_id)).toBeNull();
    await purgeClosureAddresses();
    expect(
      (
        await one(
          pool,
          "select receipt_email from private.account_closures where request_id=$1",
          [c.request_id],
        )
      )?.receipt_email,
    ).toBeNull();
    expect(
      (
        await rows(
          pool,
          "select smtp_recipient from private.deliveries where user_id=$1",
          [c.user_id],
        )
      ).every((d) => d.smtp_recipient === null),
    ).toBe(true);
    expect(await closureContext(pool, e, reviewer.id)).toBeTruthy();
  }, 45000);
  it("holds exhausted crash leases instead of looping or falsely completing", async () => {
    const u = await account(),
      c = await claimed(u, 6);
    await pool.query(
      "update private.account_closures set lease_expires_at=now()-interval '1 second' where request_id=$1",
      [c.request_id],
    );
    await claimAccountClosure();
    expect(
      (
        await one(
          pool,
          "select status from private.account_closures where request_id=$1",
          [c.request_id],
        )
      )?.status,
    ).toBe("failed");
    expect(
      (
        await one(
          pool,
          "select account_state from public.profiles where id=$1",
          [u.id],
        )
      )?.account_state,
    ).toBe("closing");
  });
  it("denies client data access and keeps storage writers serialized against a closure confirmation", async () => {
    const u = await account(),
      r = await ready(await request(u));
    const client = createAuthClient();
    await client.auth.setSession({
      access_token: u.token,
      refresh_token: u.refresh,
    });
    expect(
      (await client.schema("private").from("account_closures").select("*"))
        .error,
    ).toBeTruthy();
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query(
        "select pg_advisory_xact_lock_shared(hashtextextended('account-storage:'||$1,0))",
        [u.id],
      );
      let done = false;
      const closing = confirm(u, r).then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(done).toBe(false);
      await holder.query("commit");
      expect((await closing).status).toBe(202);
      await completed(u.id);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });
});
