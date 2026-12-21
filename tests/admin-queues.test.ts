import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, rows, one, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  adminQueueNames,
  adminQueueDefinitions,
} from "@pitchside/contracts/admin-queues";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { totp } from "./helpers/totp.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
const tag = `Queue QA ${randomUUID()}`,
  users: string[] = [],
  connectUsers: string[] = [],
  people: Record<string, any> = {};
const thread = randomUUID();
const incidentPrefix = randomUUID().slice(0, 8);
let jobIds: string[] = [],
  bookingIds: string[] = [],
  caseIds: string[] = [],
  outboxIds: string[] = [];
const expected: Record<string, number> = {
  bank_payouts: 111,
  bank_payout_scans: 111,
  connect_accounts: 111,
  transfers: 111,
  contacts: 111,
  guest_email: 111,
  file_cleanup: 111,
  incidents: 111,
  payouts: 222,
  completion_reviews: 111,
  payments: 111,
  provider_events: 111,
  messages: 111,
  cases: 111,
  deliveries: 111,
  outbox: 111,
  reviews: 111,
  audit: 111,
};
async function call(path: string, who = "admin", method = "GET", body?: any) {
  const r = await fetch(`http://127.0.0.1:4100/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${people[who]?.token || ""}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function page(queue: string, query: Record<string, string> = {}) {
  const r = await call(
    `/admin/queues/${queue}?${new URLSearchParams({ q: ["incidents", "guest_email"].includes(queue) ? incidentPrefix : queue === "file_cleanup" ? tag.toLowerCase().replace(/[^a-z0-9]/g, "_") : tag, ...query })}`,
  );
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  return r.data;
}
beforeAll(() => waitForSharedIPBudget({ api: 240, auth: 8, mfa: 5 }), 65000);
beforeAll(async () => {
  for (const name of ["admin", "ordinary"]) {
    const email = `queue-${name}-${randomUUID()}@example.test`,
      password = localDemoPassword();
    const a = await authAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    expect(a.error).toBeNull();
    const id = a.data.user!.id;
    users.push(id);
    await pool.query(
      "insert into public.profiles(id,email,full_name,is_admin,is_practitioner,verification_status) values($1,$2,$3,$4,$5,'verified')",
      [id, email, `${tag} ${name}`, name === "admin", name === "ordinary"],
    );
    const c = createAuthClient(),
      l = await c.auth.signInWithPassword({ email, password });
    expect(l.error).toBeNull();
    let token = l.data.session!.access_token;
    if (name === "admin") {
      people.password = { id, email, token };
      const f = await c.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "Queue QA",
      });
      expect(f.error).toBeNull();
      const v = await c.auth.mfa.challengeAndVerify({
        factorId: f.data!.id,
        code: totp(f.data!.totp.secret),
      });
      expect(v.error).toBeNull();
      token = v.data!.access_token;
    }
    people[name] = { id, email, token };
  }
  await transaction(async (db) => {
    const ids = Array.from({ length: 111 }, () => randomUUID());
    connectUsers.push(...ids);
    await db.query(
      "insert into auth.users(id,email) select id,'connect-queue-'||id::text||'@example.test' from unnest($1::uuid[]) id",
      [ids],
    );
    await db.query(
      "insert into public.profiles(id,email,full_name,is_practitioner) select id,email,$2,true from auth.users where id=any($1::uuid[])",
      [ids, tag],
    );
    await db.query(
      "insert into private.connect_accounts(user_id,platform_id,create_started_at,create_error) select id,'acct_queue_synthetic',now()-interval '2 days','review_required' from public.profiles where id=any($1::uuid[])",
      [ids],
    );
    await db.query(
      "insert into private.bank_payouts(connect_id,provider_id,sync_error) select id,'po_queue_'||replace(id::text,'-',''),'unavailable' from private.connect_accounts where user_id=any($1::uuid[])",
      [ids],
    );
    await db.query(
      "insert into private.bank_payout_scans(connect_id,error_code) select id,'unavailable' from private.connect_accounts where user_id=any($1::uuid[])",
      [ids],
    );
    await db.query(
      "insert into private.case_file_cleanup(storage_path,status,attempts,error_code,incident_open) select gen_random_uuid()::text||'/'||gen_random_uuid()::text,'failed',6,$1,true from generate_series(1,111)",
      [tag.toLowerCase().replace(/[^a-z0-9]/g, "_")],
    );
    await db.query(
      "insert into private.operational_incidents(id,kind,source_key,component,status,source_revision) select ($2||'-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'ops.queue_lag',$1||n,'email','open',1 from generate_series(1,111)n",
      [tag, incidentPrefix],
    );
    // High-cardinality synthetic review records, not simulated lifecycle/payment evidence.
    await db.query(
      "insert into private.support_contacts(request_id,request_hash,event_id,name,email,topic,message,consent_version) select gen_random_uuid(),repeat('a',64),gen_random_uuid(),$1,'queue@example.test','other','Synthetic queue enquiry','test-only' from generate_series(1,111)",
      [tag],
    );
    await db.query(
      `insert into private.guest_support_challenges(id,request_id,request_hash,contact_id,consent_version,created_at,expires_at,mail_status)
    select ($2||'-1111-4000-8000-'||lpad(n::text,12,'0'))::uuid,gen_random_uuid(),repeat('a',64),(select id from private.support_contacts where name=$1 limit 1),'test-only','2020-01-01'::timestamptz+(n/3)*interval '1 microsecond',clock_timestamp()+interval '1 day','failed' from generate_series(1,111)n`,
      [tag, incidentPrefix],
    );
    await db.query(
      "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,description,starts_at,ends_at,arrival_at,status) select $1,$1,$2||' '||n,'Other','Dublin','Synthetic queue ground',$2, '2035-01-01'::timestamptz+n*interval '1 day','2035-01-01'::timestamptz+n*interval '1 day'+interval '2 hours','2035-01-01'::timestamptz+n*interval '1 day','filled' from generate_series(1,333)n",
      [people.admin.id, tag],
    );
    const jobs = await rows(
      db,
      "select *,row_number() over(order by starts_at) n from public.jobs where owner_id=$1 and description=$2",
      [people.admin.id, tag],
    );
    jobIds = jobs.map((j) => j.id);
    for (const j of jobs) {
      const q = await one(
        db,
        "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,17000,'Synthetic queue practitioner','accepted',1) returning id",
        [j.id, people.ordinary.id],
      );
      const status =
        +j.n <= 111
          ? "completed"
          : +j.n <= 222
            ? "disputed"
            : "awaiting_completion";
      const b = await one(
        db,
        "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,payout_status,fee,starts_at,ends_at,identity_revealed_at) values($1,$2,$3,$4,$3,$5,'paid',$6,17000,$7,$8,now()) returning id",
        [
          j.id,
          q.id,
          people.admin.id,
          people.ordinary.id,
          status,
          status === "disputed"
            ? "paused"
            : status === "completed"
              ? "pending"
              : "not_eligible",
          j.starts_at,
          j.ends_at,
        ],
      );
      bookingIds.push(b.id);
      if (status === "completed") {
        await db.query(
          "update public.bookings set payment_provider='stripe_test' where id=$1",
          [b.id],
        );
        await db.query(
          "insert into public.reviews(booking_id,author_id,practitioner_id,rating,body,created_at) values($1,$2,$3,4,$4,'2020-01-01'::timestamptz+($5::int/3)*interval '1 microsecond')",
          [b.id, people.admin.id, people.ordinary.id, tag, j.n],
        );
        await db.query(
          "insert into private.payment_attempts(booking_id,amount,currency,status,review_reason,created_at) values($1,18500,'eur','review_required','Synthetic review','2020-01-01'::timestamptz+($2::int/3)*interval '1 microsecond')",
          [b.id, j.n],
        );
      } else if (status === "disputed") {
        const c = await one(
          db,
          "insert into public.cases(booking_id,reporter_id,category,description,created_at) values($1,$2,'dispute',$3,'2020-01-01'::timestamptz+($4::int/3)*interval '1 microsecond') returning id",
          [
            b.id,
            people.ordinary.id,
            tag + (+j.n === 112 ? " %_ literal marker" : ""),
            j.n,
          ],
        );
        caseIds.push(c.id);
      } else
        await db.query(
          "insert into private.schedule_receipts(key) values('booking.nonresponse_escalated:'||$1::text||':1')",
          [b.id],
        );
    }
    await db.query(
      "insert into public.conversations(id,kind) values($1,'support')",
      [thread],
    );
    await db.query(
      "insert into public.conversation_members(conversation_id,user_id) values($1,$2),($1,$3)",
      [thread, people.admin.id, people.ordinary.id],
    );
    await db.query(
      "insert into public.messages(conversation_id,author_id,client_message_id,body,status,created_at) select $1,$2,gen_random_uuid(),$3||' message '||n,'pending','2020-01-01'::timestamptz+(n/3)*interval '1 microsecond' from generate_series(1,111)n",
      [thread, people.ordinary.id, tag],
    );
    await db.query(
      "insert into private.provider_events(id,event_type,object_id,event_created,fingerprint,payload,status,received_at) select $1||'-'||n||case when n=25 then repeat('x',400) else '' end,$1,'fixture_object',0,'fixture','{\"secret\":\"NEVER_EXPOSE_QUEUE_PAYLOAD\"}','review','2020-01-01'::timestamptz+(n/3)*interval '1 microsecond' from generate_series(1,111)n",
      [tag],
    );
    const es = await rows(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata,error,dead_lettered_at,created_at) select $1,'operations',$2,$3,'{}','{\"secret\":\"NEVER_EXPOSE_QUEUE_PAYLOAD\"}','Synthetic queue failure',now(),'2020-01-01'::timestamptz+(n/3)*interval '1 microsecond' from generate_series(1,111)n returning id",
      [tag, thread, people.admin.id],
    );
    outboxIds = es.map((x) => x.id);
    for (const e of es) {
      const n = await one(
        db,
        "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,$3,'Synthetic queue notification','/admin','URGENT') returning id",
        [e.id, people.admin.id, tag],
      );
      await db.query(
        "insert into private.deliveries(notification_id,user_id,channel,status,error) values($1,$2,'email','failed','Synthetic SMTP failure')",
        [n.id, people.admin.id],
      );
    }
    await db.query(
      "insert into private.audit(actor_id,event,resource_id,detail,created_at) select $1,$2,$3,'{\"secret\":\"NEVER_EXPOSE_QUEUE_PAYLOAD\"}','2020-01-01'::timestamptz+(n/3)*interval '1 microsecond' from generate_series(1,111)n",
      [people.admin.id, tag, thread],
    );
  });
}, 30000);
let cleanupComplete = false;
async function cleanupQueueFixtures() {
  if (cleanupComplete) return;
  const captures = new Set<string>();
  const refs = [...users, thread, ...jobIds, ...bookingIds, ...caseIds];
  await transaction(async (db) => {
    await db.query("set local application_name='pitchside-queue-cleanup-test'");
    await db.query("delete from private.support_contacts where name=$1", [tag]);
    // Match provider/booking jobs, fanout, and profile-before-eligibility lock
    // order. Deleting booking cascades before owning profiles deadlocked with
    // the live eligibility reconciler during this fixture's cleanup.
    await db.query(
      "select id from private.provider_events where event_type=$1 order by id for update",
      [tag],
    );
    await db.query(
      "select id from public.bookings where id=any($1::uuid[]) order by id for update",
      [bookingIds],
    );
    await db.query(
      "select id from public.jobs where id=any($1::uuid[]) order by id for update",
      [jobIds],
    );
    await db.query(
      "delete from private.operational_incidents where source_key like $1",
      [tag + "%"],
    );
    await db.query(
      "delete from private.case_file_cleanup where error_code=$1",
      [tag.toLowerCase().replace(/[^a-z0-9]/g, "_")],
    );
    // Fence the live fanout worker before deleting dependent notification rows.
    const ids = (
      await rows(
        db,
        "select id from private.outbox where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[]) order by created_at,id for update",
        [users, refs],
      )
    ).map((x) => x.id);
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for update",
      [users],
    );
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where (n.event_id=any($1::uuid[]) or n.user_id=any($2::uuid[])) and d.smtp_message_id is not null",
      [ids, users],
    )) {
      const e = await findLocalCapture(d);
      if (e.outcome === "matched") captures.add(e.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[]))",
      [ids, users],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[])",
      [ids, users],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      ids,
    ]);
    await db.query(
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [users, refs],
    );
    await db.query("delete from private.provider_events where event_type=$1", [
      tag,
    ]);
    await db.query(
      "delete from private.payment_attempts where booking_id=any($1::uuid[])",
      [bookingIds],
    );
    for (const t of ["cases", "reviews", "payments"])
      await db.query(
        `delete from public.${t} where booking_id=any($1::uuid[])`,
        [bookingIds],
      );
    await db.query(
      "delete from private.schedule_receipts where split_part(key,':',2)=any($1::text[])",
      [bookingIds],
    );
    await db.query("delete from public.bookings where id=any($1::uuid[])", [
      bookingIds,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      jobIds,
    ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [
      jobIds,
    ]);
    await db.query("delete from public.messages where conversation_id=$1", [
      thread,
    ]);
    await db.query(
      "delete from public.conversation_members where conversation_id=$1",
      [thread],
    );
    await db.query("delete from public.conversations where id=$1", [thread]);
    await db.query(
      "delete from private.bank_payouts where connect_id in(select id from private.connect_accounts where user_id=any($1::uuid[]))",
      [connectUsers],
    );
    await db.query(
      "delete from private.bank_payout_scans where connect_id in(select id from private.connect_accounts where user_id=any($1::uuid[]))",
      [connectUsers],
    );
    await db.query(
      "delete from private.connect_accounts where user_id=any($1::uuid[])",
      [connectUsers],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      connectUsers,
    ]);
    await db.query("delete from auth.users where id=any($1::uuid[])", [
      connectUsers,
    ]);
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
  cleanupComplete = true;
}
afterAll(async () => {
  try {
    await cleanupQueueFixtures();
  } finally {
    await pool.end();
  }
}, 30000);
describe("Complete bounded administrator queues", () => {
  it("requires live administrator MFA before parsing every queue request", async () => {
    for (const q of adminQueueNames)
      for (const who of ["", "ordinary", "password"])
        expect((await call(`/admin/queues/${q}`, who)).status).toBe(
          who ? 403 : 401,
        );
  });
  it("walks populated legacy queues beyond the old 100-record limit without duplicates and returns the prior page exactly", async () => {
    // Auth queue high-cardinality coverage lives in auth-email-operations.test.ts.
    for (const q of Object.keys(expected)) {
      const first = await page(q);
      expect(first.total, q).toBe(expected[q]);
      expect(first.items).toHaveLength(25);
      expect(first.previous_cursor).toBeNull();
      if (q === "provider_events")
        expect(first.next_cursor.length).toBeGreaterThan(500);
      const second = await page(q, { after: first.next_cursor });
      expect(
        (await page(q, { before: second.previous_cursor })).items.map(
          (x: any) => x.id,
        ),
      ).toEqual(first.items.map((x: any) => x.id));
      const seen: string[] = [];
      let p = first;
      for (let n = 0; n < 12; n++) {
        expect(p.items.length).toBeLessThanOrEqual(25);
        seen.push(...p.items.map((x: any) => x.id));
        if (!p.next_cursor) break;
        p = await page(q, { after: p.next_cursor });
      }
      expect(seen.length, q).toBe(expected[q]);
      expect(new Set(seen).size, q).toBe(seen.length);
    }
  });
  it("binds cursors to queue, filter and literal search and rejects malformed or ambiguous requests", async () => {
    const p = await page("cases");
    for (const path of [
      "cases?after=garbage",
      "cases?filter=invalid",
      "cases?limit=1000",
      `cases?after=${p.next_cursor}&before=${p.next_cursor}`,
      `cases?filter=all&q=${encodeURIComponent(tag)}&after=${p.next_cursor}`,
      `messages?q=${encodeURIComponent(tag)}&after=${p.next_cursor}`,
      `cases?q=different&after=${p.next_cursor}`,
      "no_such_queue",
    ])
      expect((await call("/admin/queues/" + path)).status).toBe(400);
    expect((await page("cases", { q: tag + " %_" })).total).toBe(1);
    expect((await page("cases", { q: "' OR true --" })).total).toBe(0);
  });
  it("omits provider payloads, delivery snapshots and audit detail and returns real aggregate counts", async () => {
    for (const name of adminQueueNames) {
      const p = await page(name);
      expect(JSON.stringify(p)).not.toContain("NEVER_EXPOSE_QUEUE_PAYLOAD");
      for (const row of p.items)
        for (const key of [
          "queue_time",
          "cursor_time",
          "search_text",
          "payload",
          "metadata",
          "detail",
          "smtp_recipient",
          "smtp_body",
          "claim_token",
          "storage_path",
        ])
          expect(row[key]).toBeUndefined();
    }
    const summary = await call("/admin");
    expect(summary.status).toBe(200);
    expect(Object.keys(summary.data)).toEqual(["queues"]);
    for (const q of Object.keys(expected))
      expect(summary.data.queues[q]).toBeGreaterThanOrEqual(expected[q]);
    const legacy = await call("/admin/users");
    expect(legacy.status).toBe(200);
    expect(legacy.data.page_size).toBe(25);
    expect(legacy.data.items.length).toBeLessThanOrEqual(25);
  });
  it("keeps the next page stable when an earlier message is moderated and the cursor anchor disappears", async () => {
    const first = await page("messages"),
      second = await page("messages", { after: first.next_cursor });
    for (const id of [first.items[0].id, first.items.at(-1).id])
      expect(
        (
          await call(`/admin/messages/${id}`, "admin", "POST", {
            approve: false,
          })
        ).status,
      ).toBe(200);
    const again = await page("messages", { after: first.next_cursor });
    expect(again.items.map((x: any) => x.id)).toEqual(
      second.items.map((x: any) => x.id),
    );
    expect(again.total).toBe(109);
  });
  it("signals recovery when the last page is cleared by actual review actions", async () => {
    let p = await page("messages"),
      lastCursor = "";
    while (p.next_cursor) {
      lastCursor = p.next_cursor;
      p = await page("messages", { after: lastCursor });
    }
    for (const m of p.items)
      expect(
        (
          await call(`/admin/messages/${m.id}`, "admin", "POST", {
            approve: false,
          })
        ).status,
      ).toBe(200);
    const empty = await page("messages", { after: lastCursor });
    expect(empty.items).toEqual([]);
    expect(empty.reset_required).toBe(true);
    expect(empty.total).toBe(100);
  });
  it("finds and resolves a case beyond the first hundred and refreshes filtered totals", async () => {
    let p = await page("cases");
    while (p.next_cursor) p = await page("cases", { after: p.next_cursor });
    const c = p.items.at(-1);
    expect(
      (
        await call(`/admin/cases/${c.id}`, "admin", "POST", {
          action: "resume",
          resolution: "Synthetic queue review beyond first hundred records",
        })
      ).status,
    ).toBe(200);
    expect((await page("cases")).total).toBe(110);
    const resolved = await page("cases", { filter: "resolved" });
    expect(resolved.total).toBe(1);
    expect(resolved.items[0].id).toBe(c.id);
  });
  it("lets a profile-owning eligibility worker finish before deleting this queue fixture", async () => {
    const worker = await pool.connect();
    let cleanup: Promise<void> | undefined;
    try {
      await worker.query("begin");
      const pid = (await worker.query("select pg_backend_pid() pid")).rows[0]
        .pid;
      await worker.query(
        "select id from public.profiles where id=$1 for update",
        [people.ordinary.id],
      );
      cleanup = cleanupQueueFixtures();
      void cleanup.catch(() => {});
      await expect
        .poll(
          async () =>
            (
              await one(
                pool,
                `with recursive waits(pid,path) as (
                  select pid,array[pid] from pg_stat_activity where application_name='pitchside-queue-cleanup-test'
                  union all select blocker,w.path||blocker from waits w cross join lateral unnest(pg_blocking_pids(w.pid)) blocker where not blocker=any(w.path)
                ) select exists(select 1 from waits where pid=$1) blocked`,
                [pid],
              )
            ).blocked,
          { timeout: 4000, interval: 50 },
        )
        .toBe(true);
      await worker.query("set local lock_timeout='1500ms'");
      expect(
        (
          await worker.query(
            "select booking_id from private.booking_eligibility_state where booking_id=$1 for update",
            [bookingIds[111]],
          )
        ).rowCount,
      ).toBe(1);
      await worker.query("commit");
      await cleanup;
      expect(
        await one(
          pool,
          "select id from public.profiles where id=any($1::uuid[])",
          [users],
        ),
      ).toBeUndefined();
    } finally {
      await worker.query("rollback");
      worker.release();
      if (cleanup) await cleanup;
    }
  }, 30000);
});
