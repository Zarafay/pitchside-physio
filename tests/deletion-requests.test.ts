import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  deletionHolds,
  deletionContext,
  scheduleDeletionReviews,
} from "../apps/api/src/deletion-requests.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { totp } from "./helpers/totp.ts";
const password = localDemoPassword(),
  users: string[] = [],
  bulk: string[] = [],
  jobs: string[] = [],
  orgs: string[] = [];
let reviewer: any;
async function account(isAdmin = false) {
  const email = `deletion-${randomUUID()}@example.test`;
  const a = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  expect(a.error).toBeNull();
  const id = a.data.user!.id;
  users.push(id);
  await pool.query(
    "insert into public.profiles(id,email,full_name,is_admin) values($1,$2,'Deletion QA',$3)",
    [id, email, isAdmin],
  );
  const c = createAuthClient(),
    login = await c.auth.signInWithPassword({ email, password });
  expect(login.error).toBeNull();
  const token = login.data.session!.access_token;
  if (!isAdmin) return { id, email, token };
  const f = await c.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Deletion QA",
  });
  expect(f.error).toBeNull();
  const v = await c.auth.mfa.challengeAndVerify({
    factorId: f.data!.id,
    code: totp(f.data!.totp.secret),
  });
  expect(v.error).toBeNull();
  return { id, email, passwordToken: token, token: v.data!.access_token };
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
  return { status: r.status, data: await r.json() };
}
const request = (u: any, secret = password) =>
  call("/me/deletion", u, "POST", { password: secret, acknowledge: true });
const cancel = (u: any, id: string, secret = password) =>
  call(`/me/deletion/${id}/cancel`, u, "POST", { password: secret });
const review = (r: any, extra: any = {}) =>
  call(`/admin/deletion-requests/${r.id}/review`, reviewer, "POST", {
    version: r.version,
    status: "held",
    public_note: "Please resolve the listed responsibilities.",
    internal_note: "INTERNAL STAFF NOTE MUST STAY PRIVATE",
    review_in_days: 7,
    ...extra,
  });
async function makeJob(u: any) {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,ends_at,arrival_at) values($1,$1,'Deletion QA job','Rugby','Dublin','Ground',now()+interval '10 days',now()+interval '10 days 2 hours',now()+interval '9 days 23 hours') returning id",
    [u.id],
  );
  jobs.push(j.id);
  return j.id;
}
beforeAll(() => waitForSharedIPBudget({ api: 180, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  reviewer = await account(true);
}, 30000);
afterAll(async () => {
  const all = [...users, ...bulk],
    requests = (
      await rows(
        pool,
        "select id from private.deletion_requests where user_id=any($1::uuid[])",
        [all],
      )
    ).map((x) => x.id),
    captures = new Set<string>();
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.resource_id=any($1::uuid[]) or e.actor_id=any($2::uuid[]) or e.recipient_ids && $2::uuid[]",
    [requests, all],
  ))
    if (d.smtp_message_id) {
      const ev = await findLocalCapture(d);
      if (ev.outcome === "matched") captures.add(ev.capture_id);
    }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) or recipient_ids && $2::uuid[] for update",
        [requests, all],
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
    await db.query(
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [all, requests],
    );
    await db.query(
      "delete from private.schedule_receipts where split_part(key,':',2)=any($1::text[])",
      [requests],
    );
    await db.query(
      "delete from private.deletion_requests where user_id=any($1::uuid[])",
      [all],
    );
    await db.query(
      "delete from private.provider_refunds where attempt_id in(select id from private.payment_attempts where booking_id in(select id from public.bookings where job_id=any($1::uuid[])))",
      [jobs],
    );
    await db.query(
      "delete from private.payment_attempts where booking_id in(select id from public.bookings where job_id=any($1::uuid[]))",
      [jobs],
    );
    await db.query(
      "delete from public.cases where booking_id in(select id from public.bookings where job_id=any($1::uuid[]))",
      [jobs],
    );
    for (const table of ["payments", "bookings", "quotes", "applications"])
      await db.query(
        `delete from public.${table} where job_id=any($1::uuid[])`,
        [jobs],
      );
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    await db.query(
      "delete from public.memberships where user_id=any($1::uuid[])",
      [all],
    );
    await db.query(
      "delete from public.organisations where id=any($1::uuid[])",
      [orgs],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      all,
    ]);
    await db.query("delete from auth.users where id=any($1::uuid[])", [bulk]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
}, 30000);
describe("Deletion request intake and privacy review", () => {
  it("requires verified ownership, password, acknowledgement and admin MFA without changing sessions", async () => {
    const u = await account();
    expect((await request(null)).status).toBe(401);
    expect((await request(u, "wrong")).status).toBe(403);
    expect(
      (await call("/me/deletion", u, "POST", { password, acknowledge: false }))
        .status,
    ).toBe(400);
    expect(
      (
        await call("/me/deletion", u, "POST", {
          password,
          acknowledge: true,
          user_id: reviewer.id,
        })
      ).status,
    ).toBe(400);
    expect(
      (await request({ ...reviewer, token: reviewer.passwordToken })).status,
    ).toBe(403);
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
    expect((await request(u)).status).toBe(403);
  });
  it("deduplicates concurrent intake and captures safe self/admin emails without erasing or closing the account", async () => {
    const u = await account();
    const [a, b] = await Promise.all([request(u), request(u)]);
    expect(a.status).toBe(201);
    expect(b.data.id).toBe(a.data.id);
    await processEvents();
    await deliverEmails();
    const e = await one(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='account.deletion_requested'",
      [a.data.id],
    );
    expect(e.metadata).toEqual({ version: 1 });
    for (const target of [u, reviewer]) {
      // A concurrent live worker may own the sending lease. Wait for that
      // same delivery and its SMTP capture, never resend or skip the assertion.
      const d = await vi.waitFor(
        async () => {
          const current = await one(
            pool,
            "select d.*,n.body,n.href from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
            [e.id, target.id],
          );
          expect(current?.status).toBe("accepted");
          expect((await findLocalCapture(current)).outcome).toBe("matched");
          return current;
        },
        { timeout: 4000, interval: 50 },
      );
      expect(d.body.toLowerCase()).toContain("no data has been erased.");
      expect(d.body).not.toContain(u.email);
      expect((await findLocalCapture(d)).outcome).toBe("matched");
    }
    expect((await call("/me", u, "GET")).status).toBe(200);
    expect((await call("/me/deletion", u, "GET")).data.erasure_available).toBe(
      false,
    );
    expect(
      await rows(
        pool,
        "select id from private.deletion_requests where user_id=$1",
        [u.id],
      ),
    ).toHaveLength(1);
  });
  it("isolates self data and admin notes, requires current review version and rejects completed/erasure claims", async () => {
    const u = await account(),
      other = await account(),
      r = (await request(u)).data;
    expect((await cancel(other, r.id)).status).toBe(404);
    expect((await call("/admin/deletion-requests", other, "GET")).status).toBe(
      403,
    );
    expect(
      (
        await call(
          "/admin/deletion-requests",
          { ...reviewer, token: reviewer.passwordToken },
          "GET",
        )
      ).status,
    ).toBe(403);
    expect((await review(r)).status).toBe(200);
    expect((await review(r)).status).toBe(409);
    const mine = (await call("/me/deletion", u, "GET")).data;
    expect(mine.request.status).toBe("held");
    expect(mine.request.public_note).toContain("resolve");
    expect(JSON.stringify(mine)).not.toContain("INTERNAL STAFF");
    expect(mine.request.reviewed_by).toBeUndefined();
    expect(
      (await review({ ...r, version: 2 }, { status: "completed" })).status,
    ).toBe(400);
    expect(
      (await review({ ...r, version: 2 }, { review_in_days: 0 })).status,
    ).toBe(400);
    await processEvents();
    await deliverEmails();
    const note = await one(
      pool,
      "select n.* from public.notifications n join private.outbox e on e.id=n.event_id where e.resource_id=$1 and e.event_type='account.deletion_review_updated' and n.user_id=$2",
      [r.id, u.id],
    );
    expect(note.body).not.toContain("INTERNAL STAFF");
    const response = await fetch(
      `${process.env.SUPABASE_URL}/rest/v1/deletion_requests?select=*`,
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
  it("cancels idempotently, invalidates stale review and claimed request mail, and permits a new request", async () => {
    const u = await account(),
      r = (await request(u)).data;
    await processEvents();
    const e = await one(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='account.deletion_requested'",
      [r.id],
    );
    const d = await one(
      pool,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and n.user_id=$2 and d.channel='email'",
      [e.id, u.id],
    );
    expect((await cancel(u, r.id)).status).toBe(200);
    expect((await cancel(u, r.id)).status).toBe(200);
    expect((await review(r)).status).toBe(409);
    expect(await deletionContext(pool, e, u.id)).toBeNull();
    await pool.query(
      "update private.deliveries set status='sending',claim_token=$2,claimed_at=now(),lease_expires_at=now()+interval '1 minute' where id=$1",
      [d.id, randomUUID()],
    );
    const sender = vi.fn();
    await deliverClaimedEmail(
      (await one(pool, "select * from private.deliveries where id=$1", [
        d.id,
      ]))!,
      sender as any,
    );
    expect(sender).not.toHaveBeenCalled();
    expect(
      (
        await one(pool, "select status from private.deliveries where id=$1", [
          d.id,
        ])
      )?.status,
    ).toBe("suppressed");
    const again = await request(u);
    expect(again.status).toBe(201);
    expect(again.data.id).not.toBe(r.id);
    expect((await call("/me", u, "GET")).status).toBe(200);
  });
  it("recomputes ownership, booking, case and provider holds from current records", async () => {
    const u = await account(),
      p = await account(),
      j = await makeJob(u);
    const org = (await one(
      pool,
      "insert into public.organisations(name,county) values('Deletion QA club','Dublin') returning id",
    ))!.id;
    orgs.push(org);
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner')",
      [org, u.id],
    );
    const q = await one(
      pool,
      "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,15000,'Candidate',1) returning id",
      [j, p.id],
    );
    const b = await one(
      pool,
      "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,fee,starts_at,ends_at) values($1,$2,$3,$4,$3,15000,now()+interval '10 days',now()+interval '10 days 2 hours') returning id",
      [j, q.id, u.id, p.id],
    );
    await pool.query(
      "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'review','Synthetic case')",
      [b.id, p.id],
    );
    await pool.query(
      "insert into private.payment_attempts(booking_id,amount,currency,status) values($1,16500,'eur','review_required')",
      [b.id],
    );
    let h = await deletionHolds(pool, u.id);
    expect(h.counts).toMatchObject({
      club_ownership: 1,
      booking_obligations: 1,
      open_cases: 1,
      open_requests: 1,
      provider_finance: 1,
    });
    expect(h.erasure_available).toBe(false);
    await pool.query(
      "update public.bookings set status='cancelled',payment_status='refunded' where id=$1",
      [b.id],
    );
    await pool.query(
      "update public.cases set status='resolved' where booking_id=$1",
      [b.id],
    );
    await pool.query("update public.jobs set status='closed' where id=$1", [j]);
    await pool.query(
      "update private.payment_attempts set status='canceled' where booking_id=$1",
      [b.id],
    );
    await pool.query(
      "update public.memberships set role='manager' where user_id=$1",
      [u.id],
    );
    h = await deletionHolds(pool, u.id);
    expect(Object.values(h.counts).every((n) => n === 0)).toBe(true);
    expect(h.retention_review_required).toBe(true);
    expect(h.erasure_available).toBe(false);
  });
  it("schedules overdue review once per version and never treats the date as deletion approval", async () => {
    const u = await account(),
      r = (await request(u)).data;
    await pool.query(
      "update private.deletion_requests set review_due_at=now()-interval '1 minute' where id=$1",
      [r.id],
    );
    await Promise.all([scheduleDeletionReviews(), scheduleDeletionReviews()]);
    const es = await rows(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='account.deletion_review_due'",
      [r.id],
    );
    expect(es).toHaveLength(1);
    expect(await deletionContext(pool, es[0], u.id)).toBeNull();
    expect(await deletionContext(pool, es[0], reviewer.id)).not.toBeNull();
    expect(
      (
        await one(
          pool,
          "select status from private.deletion_requests where id=$1",
          [r.id],
        )
      )?.status,
    ).toBe("requested");
    expect((await review(r)).status).toBe(200);
    expect(await deletionContext(pool, es[0], reviewer.id)).toBeNull();
    await pool.query(
      "update private.deletion_requests set review_due_at=now()-interval '1 minute' where id=$1",
      [r.id],
    );
    await scheduleDeletionReviews();
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='account.deletion_review_due'",
        [r.id],
      ),
    ).toHaveLength(2);
  });
  it("does not let already-notified overdue rows starve later requests", async () => {
    const ids = Array.from({ length: 102 }, () => randomUUID());
    bulk.push(...ids);
    const rs = await transaction(async (db) => {
      await db.query(
        "insert into auth.users(id,email) select i,i||'@example.test' from unnest($1::uuid[]) i",
        [ids],
      );
      await db.query(
        "insert into public.profiles(id,email,full_name) select i,i||'@example.test','Deletion batch QA' from unnest($1::uuid[]) i",
        [ids],
      );
      await db.query(
        "insert into private.deletion_requests(user_id,review_due_at) select i,now()-interval '2 days' from unnest($1::uuid[]) i",
        [ids],
      );
      const requests = await rows(
        db,
        "select id from private.deletion_requests where user_id=any($1::uuid[]) order by id",
        [ids],
      );
      for (const r of requests.slice(0, 100))
        await db.query(
          "insert into private.schedule_receipts(key) values('account.deletion_review_due:'||$1||':1')",
          [r.id],
        );
      return requests;
    });
    await scheduleDeletionReviews();
    const es = await rows(
      pool,
      "select resource_id from private.outbox where event_type='account.deletion_review_due' and resource_id=any($1::uuid[])",
      [rs.map((r) => r.id)],
    );
    expect(es.map((e) => e.resource_id).sort()).toEqual(
      rs
        .slice(100)
        .map((r) => r.id)
        .sort(),
    );
  });
  it("rolls back request/audit or review changes when the lifecycle event fails", async () => {
    const u = await account(),
      name = "qa_deletion_" + randomUUID().replaceAll("-", "");
    await pool.query(
      `alter table private.outbox add constraint ${name} check(not(event_type='account.deletion_requested' and actor_id='${u.id}'::uuid)) not valid`,
    );
    try {
      expect((await request(u)).status).toBe(500);
      expect(
        await rows(
          pool,
          "select id from private.deletion_requests where user_id=$1",
          [u.id],
        ),
      ).toHaveLength(0);
    } finally {
      await pool.query(`alter table private.outbox drop constraint ${name}`);
    }
    const r = (await request(u)).data;
    await pool.query(
      `alter table private.outbox add constraint ${name} check(not(event_type='account.deletion_review_updated' and resource_id='${r.id}'::uuid)) not valid`,
    );
    try {
      expect((await review(r)).status).toBe(500);
      expect(
        await one(
          pool,
          "select version,status from private.deletion_requests where id=$1",
          [r.id],
        ),
      ).toEqual({ version: 1, status: "requested" });
    } finally {
      await pool.query(`alter table private.outbox drop constraint ${name}`);
    }
  });
  it("keeps paginated admin results bounded and disallows self review", async () => {
    const own = (await request(reviewer)).data;
    expect((await review(own)).status).toBe(403);
    const page = await call(
      "/admin/deletion-requests?filter=all&page=1",
      reviewer,
      "GET",
    );
    expect(page.status).toBe(200);
    expect(page.data.items.length).toBeLessThanOrEqual(20);
    expect(page.data.total).toBeGreaterThan(100);
    expect(
      (await call("/admin/deletion-requests?page=0", reviewer, "GET")).status,
    ).toBe(400);
    expect(
      (
        await call("/admin/deletion-requests?filter=overdue", reviewer, "GET")
      ).data.items.every(
        (r: any) => new Date(r.review_due_at).getTime() < Date.now(),
      ),
    ).toBe(true);
  });
  it("shares password attempt limits across request/cancel and case variants", async () => {
    const u = await account(),
      r = (await request(u)).data;
    for (let i = 0; i < 4; i++)
      expect(
        (
          await call(
            i % 2 ? `/ME/DELETION/${r.id}/CANCEL` : "/me/deletion",
            u,
            "POST",
            i % 2
              ? { password: "wrong" }
              : { password: "wrong", acknowledge: true },
          )
        ).status,
      ).toBe(403);
    expect((await cancel(u, r.id)).status).toBe(429);
    expect((await call("/me/deletion", u, "GET")).status).toBe(200);
  });
});
