import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { pool, rows, one, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  buildAccountExport,
  exportContext,
  expireAccountExports,
} from "../apps/api/src/account-export.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
  claimLockedEmail,
} from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
const password = localDemoPassword(),
  users: string[] = [],
  jobs: string[] = [],
  orgs: string[] = [],
  threads: string[] = [];
async function account() {
  const email = `export-${randomUUID()}@example.test`;
  const a = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(a.error).toBeNull();
  const id = a.data.user!.id;
  users.push(id);
  await pool.query(
    "insert into public.profiles(id,email,full_name) values($1,$2,'Export QA')",
    [id, email],
  );
  const login = await createAuthClient().auth.signInWithPassword({
    email,
    password,
  });
  expect(login.error).toBeNull();
  return { id, email, token: login.data.session!.access_token };
}
async function call(path: string, who: any, method = "POST", body: any = {}) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${who.token}` } : {}),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json(), headers: r.headers };
}
const prepare = (u: any, key = randomUUID(), secret = password) =>
  call("/me/exports", u, "POST", { request_key: key, password: secret });
const download = (u: any, id: string, secret = password) =>
  call(`/me/exports/${id}/download`, u, "POST", { password: secret });
async function job(u: any) {
  const j = await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,ends_at,arrival_at,contact_name,contact_phone) values($1,$1,'Export QA fixture','Rugby','Dublin','Private venue',now()+interval '5 days',now()+interval '5 days 2 hours',now()+interval '4 days 23 hours','OTHER CONTACT SECRET','OTHER PHONE SECRET') returning id`,
    [u.id],
  );
  jobs.push(j.id);
  return j.id;
}
beforeAll(() => waitForSharedIPBudget({ api: 160, auth: 15, mfa: 10 }), 65000);
afterAll(async () => {
  const captures = new Set<string>();
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d where user_id=any($1::uuid[]) and smtp_message_id is not null",
    [users],
  )) {
    const e = await findLocalCapture(d);
    if (e.outcome === "matched") captures.add(e.capture_id);
  }
  await transaction(async (db) => {
    // The sender locks the profile before its delivery at the send boundary.
    // Teardown must use the same order while the local worker is running.
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for no key update",
      [users],
    );
    const es = (
      await rows(
        db,
        "select id from private.outbox where actor_id=any($1::uuid[]) or recipient_ids && $1::uuid[] for update",
        [users],
      )
    ).map((x) => x.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [es],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query("delete from private.audit where actor_id=any($1::uuid[])", [
      users,
    ]);
    for (const t of ["messages", "conversation_members"])
      await db.query(
        `delete from public.${t} where conversation_id=any($1::uuid[])`,
        [threads],
      );
    await db.query(
      "delete from public.conversations where id=any($1::uuid[])",
      [threads],
    );
    for (const t of ["cases", "reschedule_requests", "reviews"])
      await db.query(
        `delete from public.${t} where booking_id in(select id from public.bookings where job_id=any($1::uuid[]))`,
        [jobs],
      );
    for (const t of [
      "payments",
      "bookings",
      "quotes",
      "applications",
      "saved_jobs",
    ])
      await db.query(`delete from public.${t} where job_id=any($1::uuid[])`, [
        jobs,
      ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    await db.query(
      "delete from public.availability_blocks where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from private.device_tokens where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from public.organisation_invites where organisation_id=any($1::uuid[])",
      [orgs],
    );
    await db.query(
      "delete from public.memberships where user_id=any($1::uuid[])",
      [users],
    );
    await db.query(
      "delete from public.organisations where id=any($1::uuid[])",
      [orgs],
    );
    await db.query(
      "delete from private.deletion_requests where user_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
}, 30000);
describe("Password-confirmed private account exports", () => {
  it("denies anonymous, wrong password, impersonation, suspension and MFA-incomplete access", async () => {
    const u = await account();
    expect((await prepare(null)).status).toBe(401);
    expect((await prepare(u, randomUUID(), "wrong password")).status).toBe(403);
    expect(
      (
        await call("/me/exports", u, "POST", {
          request_key: randomUUID(),
          password,
          user_id: randomUUID(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from auth.sessions where user_id=$1",
          [u.id],
        )
      )?.n,
    ).toBe(1);
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [u.id],
    );
    expect((await prepare(u)).status).toBe(403);
    await pool.query(
      "update public.profiles set verification_status='pending',is_admin=true where id=$1",
      [u.id],
    );
    expect((await prepare(u)).status).toBe(403);
  });
  it("exports explicit own records without other account identifiers, secrets or staff notes", async () => {
    const u = await account(),
      other = await account(),
      ownJob = await job(u),
      otherJob = await job(other);
    const org = (await one(
      pool,
      "insert into public.organisations(name,county) values('Export QA team','Dublin') returning id",
    ))!.id;
    orgs.push(org);
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'manager'),($1,$3,'owner')",
      [org, u.id, other.id],
    );
    await pool.query(
      "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,message,job_version) values($1,$2,15000,'Private candidate','MY QUOTE',1),($3,$4,16000,'Other candidate','OTHER QUOTE SECRET',1)",
      [otherJob, u.id, ownJob, other.id],
    );
    const thread = (await one(
      pool,
      "insert into public.conversations(kind) values('support') returning id",
    ))!.id;
    threads.push(thread);
    await pool.query(
      "insert into public.messages(conversation_id,author_id,client_message_id,body,status) values($1,$2,$3,'MY UNRELEASED MESSAGE','pending'),($1,$4,$5,'OTHER MESSAGE SECRET','released')",
      [thread, u.id, randomUUID(), other.id, randomUUID()],
    );
    await pool.query(
      "insert into public.conversation_members(conversation_id,user_id,email_muted) values($1,$2,true)",
      [thread, u.id],
    );
    await pool.query(
      "insert into private.device_tokens(user_id,platform,token) values($1,'ios','SECRET_DEVICE_'||$2)",
      [u.id, randomUUID()],
    );
    await pool.query(
      "insert into public.organisation_invites(organisation_id,invitee_id,inviter_id,invitee_email,role) values($1,$2,$3,$4,'manager')",
      [org, u.id, other.id, u.email],
    );
    await pool.query(
      "insert into public.credentials(user_id,kind,label,review_note,storage_path) values($1,'insurance','MY INSURANCE','STAFF NOTE SECRET','PRIVATE STORAGE SECRET')",
      [u.id],
    );
    await pool.query(
      "insert into private.deletion_requests(user_id,status,public_note,internal_note,reviewed_by) values($1,'cancelled','MY PRIVACY REVIEW','PRIVACY STAFF SECRET',$2),($2,'requested','OTHER PRIVACY SECRET','OTHER STAFF SECRET',null)",
      [u.id, other.id],
    );
    const r = await prepare(u);
    expect(r.status).toBe(201);
    const d = await download(u, r.data.id);
    expect(d.status).toBe(200);
    const raw = JSON.stringify(d.data);
    for (const secret of [
      other.email,
      other.id,
      "OTHER MESSAGE SECRET",
      "OTHER QUOTE SECRET",
      "STAFF NOTE SECRET",
      "PRIVACY STAFF SECRET",
      "OTHER PRIVACY SECRET",
      "OTHER STAFF SECRET",
      "PRIVATE STORAGE SECRET",
      "OTHER CONTACT SECRET",
      "OTHER PHONE SECRET",
      "SECRET_DEVICE_",
      password,
      u.token,
    ])
      expect(raw).not.toContain(secret);
    expect(raw).toContain("MY QUOTE");
    expect(d.data.sections.deletion_requests).toHaveLength(1);
    expect(d.data.sections.deletion_requests[0]).toMatchObject({
      status: "cancelled",
      public_note: "MY PRIVACY REVIEW",
    });
    expect(Object.keys(d.data.sections)).toHaveLength(58);
    expect(d.data.sections.security_activity).toEqual([]);
    expect(d.data.sections.security_activity_history).toEqual([]);
    expect(d.data.sections.booking_detail_agreements).toEqual([]);
    expect(d.data.sections.advert_refund_reviews).toEqual([]);
    expect(d.data.sections.advert_payment_orders).toEqual([]);
    expect(d.data.sections.advert_payment_history).toEqual([]);
    expect(d.data.sections.advert_refund_instructions).toEqual([]);
    expect(d.data.sections.advert_refund_history).toEqual([]);
    expect(d.data.sections.advert_refund_events).toEqual([]);
    expect(d.data.sections.advert_refund_executions).toEqual([]);
    expect(d.data.sections.advert_refund_attempts).toEqual([]);
    expect(d.data.sections.advert_refund_observations).toEqual([]);
    expect(d.data.sections.staff_access).toEqual([]);
    expect(d.data.sections.staff_access_changes).toEqual([]);
    expect(d.data.sections.authored_guest_replies).toEqual([]);
    expect(d.data.sections.guest_email_review_receipts).toEqual([]);
    expect(d.data.sections.auth_email_review_receipts).toEqual([]);
    expect(d.data.sections.support_cases).toEqual([]);
    expect(d.data.sections.support_status_history).toEqual([]);
    expect(d.data.sections.conversation_access_changes).toEqual([]);
    expect(d.data.sections.message_reports).toEqual([]);
    expect(d.data.sections.credential_eligibility).toEqual([]);
    expect(d.data.sections.credential_information).toEqual([]);
    expect(raw).toContain("MY UNRELEASED MESSAGE");
    expect(d.data.sections.authored_jobs.map((x: any) => x.id)).toEqual([
      ownJob,
    ]);
    expect(d.data.sections.credentials[0].has_document).toBe(true);
    expect(d.data.sections.invitations[0]).toMatchObject({
      recipient: true,
      inviter: false,
    });
    expect(d.data.sections.devices[0].platform).toBe("ios");
    expect(d.data.sections.conversation_preferences[0].email_muted).toBe(true);
    expect(d.data.sections.memberships).toEqual([
      { organisation_id: org, role: "manager" },
    ]);
    expect(d.headers.get("cache-control")).toBe("no-store");
    expect(d.headers.get("content-disposition")).toContain("attachment");
    const stored = await one(
      pool,
      "select payload,sha256 from private.account_exports where id=$1",
      [r.data.id],
    );
    expect(createHash("sha256").update(stored.payload).digest("hex")).toBe(
      r.data.sha256,
    );
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from auth.sessions where user_id=$1",
          [u.id],
        )
      )?.n,
    ).toBe(1);
    expect((await call("/me", u, "GET")).status).toBe(200);
  });
  it("includes personal booking/payment participation and own photo without exposing counterpart identities", async () => {
    const u = await account(),
      other = await account(),
      j = await job(other);
    const q = await one(
      pool,
      "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,15000,'Candidate',1) returning id",
      [j, u.id],
    );
    const b = await one(
      pool,
      "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,fee,starts_at,ends_at) values($1,$2,$3,$4,$3,15000,now()+interval '5 days',now()+interval '5 days 2 hours') returning id",
      [j, q.id, other.id, u.id],
    );
    await pool.query(
      "insert into public.payments(booking_id,job_id,payer_id,kind,amount,status,idempotency_key) values($1,$2,$3,'fixture',16500,'succeeded',$4),($1,$2,$3,'payout',15000,'succeeded',$5)",
      [b.id, j, other.id, randomUUID(), randomUUID()],
    );
    const bytes = Buffer.from("Synthetic photo fixture");
    await pool.query(
      "insert into private.profile_photos(user_id,content,content_hash,scanner_engine) values($1,$2,$3,'QA')",
      [u.id, bytes, createHash("sha256").update(bytes).digest("hex")],
    );
    const r = await prepare(u),
      d = await download(u, r.data.id);
    expect(d.status).toBe(200);
    expect(d.data.sections.bookings[0]).toMatchObject({
      id: b.id,
      practitioner: true,
      requester: false,
      payer: false,
      fee: 15000,
    });
    expect(d.data.sections.payments.map((p: any) => p.kind)).toEqual([
      "payout",
    ]);
    expect(
      Buffer.from(d.data.sections.profile_photo[0].content_base64, "base64"),
    ).toEqual(bytes);
    expect(JSON.stringify(d.data)).not.toContain(other.id);
    expect(JSON.stringify(d.data)).not.toContain(other.email);
  });
  it("keeps creation idempotent under concurrency and sends one private inbox/email", async () => {
    const u = await account(),
      key = randomUUID();
    const [a, b] = await Promise.all([prepare(u, key), prepare(u, key)]);
    expect(a.status).toBe(201);
    expect(b.data.id).toBe(a.data.id);
    await processEvents();
    await deliverEmails();
    const events = await rows(
      pool,
      "select * from private.outbox where actor_id=$1 and event_type='account.export_ready'",
      [u.id],
    );
    expect(events).toHaveLength(1);
    expect(events[0].metadata).toEqual({});
    const notice = await one(
      pool,
      "select * from public.notifications where event_id=$1",
      [events[0].id],
    );
    expect(notice.href).toBe("/settings");
    expect(notice.body).not.toContain(u.email);
    expect(mobileNotificationRoute(notice.href)).toBe("/profile/settings");
    // The running worker can own this claim; wait for its durable result.
    await expect
      .poll(
        async () =>
          (
            await one(
              pool,
              "select status from private.deliveries where notification_id=$1 and channel='email'",
              [notice.id],
            )
          )?.status,
        { timeout: 10000 },
      )
      .toBe("accepted");
    const delivery = await one(
      pool,
      "select * from private.deliveries where notification_id=$1 and channel='email'",
      [notice.id],
    );
    expect((await findLocalCapture(delivery)).outcome).toBe("matched");
  });
  it("prevents cross-account and direct Data API access, including an unrelated admin identity", async () => {
    const u = await account(),
      other = await account();
    const r = await prepare(u);
    expect((await download(other, r.data.id)).status).toBe(404);
    expect((await call("/me/exports", other, "GET")).data).toEqual([]);
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      other.id,
    ]);
    expect((await download(other, r.data.id)).status).toBe(403);
    const response = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/account_exports?select=*`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${u.token}`,
          "Accept-Profile": "private",
        },
      },
    );
    expect(response.ok).toBe(false);
  });
  it("replaces previous archives, rejects stale retries and suppresses already claimed stale email", async () => {
    const u = await account(),
      key = randomUUID(),
      old = await prepare(u, key);
    // Stage a separate, already-owned pre-send attempt atomically. The real
    // export notice can already have been sent by the background worker; do
    // not rewrite its completed SMTP evidence into an impossible claim.
    const { event, claimed } = await transaction(async (db) => {
      const event = await one(
        db,
        "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,processed_at) values('account.export_ready','account_export',$1,$2,$3,now()) returning *",
        [old.data.id, u.id, [u.id]],
      );
      const notice = await one(
        db,
        "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Synthetic export ready','Open account settings.','/settings','SECURITY') returning id",
        [event.id, u.id],
      );
      const delivery = await one(
        db,
        "insert into private.deliveries(notification_id,user_id,channel,next_attempt_at) values($1,$2,'email',now()+interval '1 hour') returning id",
        [notice.id, u.id],
      );
      return { event, claimed: await claimLockedEmail(db, delivery.id) };
    });
    expect(await exportContext(pool, event, u.id)).not.toBeNull();
    const latest = await prepare(u);
    expect(latest.status).toBe(201);
    expect((await download(u, old.data.id)).status).toBe(410);
    expect((await prepare(u, key)).status).toBe(410);
    expect(await exportContext(pool, event, u.id)).toBeNull();
    const sender = vi.fn();
    await deliverClaimedEmail(claimed, sender as any);
    expect(sender).not.toHaveBeenCalled();
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          claimed.id,
        ])
      )?.status,
    ).toBe("suppressed");
  });
  it("rejects expired downloads before maintenance and purges expired/suspended payloads", async () => {
    const u = await account(),
      r = await prepare(u);
    await pool.query(
      "update private.account_exports set created_at=now()-interval '2 hours',expires_at=now()-interval '1 minute' where id=$1",
      [r.data.id],
    );
    expect((await download(u, r.data.id)).status).toBe(410);
    expect((await call("/me/exports", u, "GET")).data).toEqual([]);
    await expireAccountExports(pool);
    expect(
      (
        await one(
          pool,
          "select payload from private.account_exports where id=$1",
          [r.data.id],
        )
      )?.payload,
    ).toBeNull();
    const other = await account(),
      b = await prepare(other);
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [other.id],
    );
    expect((await download(other, b.data.id)).status).toBe(403);
    await expireAccountExports(pool);
    expect(
      (
        await one(
          pool,
          "select payload from private.account_exports where id=$1",
          [b.data.id],
        )
      )?.payload,
    ).toBeNull();
  });
  it("rolls back archive replacement and audit when the ready event cannot commit", async () => {
    const u = await account(),
      old = await prepare(u),
      name = "qa_export_" + randomUUID().replaceAll("-", "");
    await pool.query(
      `alter table private.outbox add constraint ${name} check(not(event_type='account.export_ready' and actor_id='${u.id}'::uuid)) not valid`,
    );
    try {
      expect((await prepare(u)).status).toBe(500);
      expect(
        (
          await rows(
            pool,
            "select id from private.account_exports where user_id=$1 and payload is not null",
            [u.id],
          )
        ).map((x) => x.id),
      ).toEqual([old.data.id]);
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from private.audit where actor_id=$1 and event='account.export_prepared'",
            [u.id],
          )
        )?.n,
      ).toBe(1);
    } finally {
      await pool.query(`alter table private.outbox drop constraint ${name}`);
    }
  });
  it("fails visibly instead of truncating oversized record sets or bytes", async () => {
    const u = await account();
    await pool.query(
      "insert into public.availability_blocks(user_id,starts_at,ends_at,label) select $1,now()+i*interval '1 hour',now()+(i+1)*interval '1 hour','Bulk export QA' from generate_series(1,5001) i",
      [u.id],
    );
    const r = await prepare(u);
    expect(r.status).toBe(413);
    expect(r.data.error).toContain("no partial file");
    expect(
      await rows(
        pool,
        "select id from private.account_exports where user_id=$1",
        [u.id],
      ),
    ).toHaveLength(0);
    await pool.query(
      "delete from public.availability_blocks where user_id=$1",
      [u.id],
    );
    await pool.query(
      "update public.profiles set bio=repeat('X',8388608) where id=$1",
      [u.id],
    );
    await expect(buildAccountExport(pool, u.id)).rejects.toMatchObject({
      status: 413,
    });
    await pool.query("update public.profiles set bio='' where id=$1", [u.id]);
  });
  it("shares a durable attempt budget across create/download route casing without blocking read-only settings", async () => {
    const u = await account(),
      r = await prepare(u);
    expect(r.status).toBe(201);
    for (let i = 0; i < 4; i++)
      expect(
        (
          await call(
            i % 2 ? `/ME/EXPORTS/${r.data.id}/DOWNLOAD` : "/me/exports",
            u,
            "POST",
            i % 2
              ? { password: "wrong" }
              : { password: "wrong", request_key: randomUUID() },
          )
        ).status,
      ).toBe(403);
    expect((await download(u, r.data.id)).status).toBe(429);
    expect((await prepare(u)).status).toBe(429);
    expect((await call("/me/exports", u, "GET")).status).toBe(200);
  });
});
