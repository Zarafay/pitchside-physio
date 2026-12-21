import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import fs from "node:fs";
import pg from "pg";
import { parse } from "dotenv";
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, afterAll, it, expect } from "vitest";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import {
  createRefundFixture,
  paidRefundBooking,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  caseEvidenceContext,
  scheduleCaseEvidence,
  evidenceDeadlinePhase,
} from "../apps/api/src/case-evidence.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
const runtime = new pg.Pool({
  connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
});
let f: RefundFixture, b: any, c: any;
const orgs: string[] = [];
const question = "PRIVATE QUESTION: describe the synthetic fixture timeline",
  response =
    "PRIVATE RESPONSE: the synthetic participant supplied their account";
async function api(path: string, who = "admin", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(f.people[who]?.token
        ? { Authorization: "Bearer " + f.people[who].token }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
const current = () =>
  one(pool, "select * from public.cases where id=$1", [c.id]);
const view = (who = "admin", page = 1) =>
  api(`/cases/${c.id}/evidence?page=${page}`, who);
const ev = (type: string) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at,id",
    [c.id, type],
  );
async function ask(who = "practitioner", key = randomUUID(), v?: number) {
  return api(`/admin/cases/${c.id}/evidence`, "admin", {
    respondent_id: f.people[who].id,
    request_key: key,
    review_version: v ?? (await current()).review_version,
    question,
  });
}
async function requested(who = "practitioner") {
  const r = await ask(who);
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  return one(pool, "select * from private.case_evidence_requests where id=$1", [
    r.data.id,
  ]);
}
const reply = (r: any, who = "practitioner", text = response) =>
  api(`/cases/${c.id}/evidence/${r.id}/reply`, who, {
    revision: r.revision,
    response: text,
  });
const withdraw = async (r: any) =>
  api(`/admin/cases/${c.id}/evidence/${r.id}/withdraw`, "admin", {
    revision: r.revision,
    review_version: (await current()).review_version,
  });
async function due(r: any, hours: number) {
  await pool.query(
    "update private.case_evidence_requests set created_at=clock_timestamp()-interval '5 days',due_at=clock_timestamp()+($2*interval '1 hour') where id=$1",
    [r.id, hours],
  );
}
beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
  const login = await createAuthClient().auth.signInWithPassword({
    email: "new@example.test",
    password: localDemoPassword(),
  });
  if (login.error) throw login.error;
  f.people.manager = {
    id: login.data.user!.id,
    token: login.data.session!.access_token,
  };
}, 65000);
beforeEach(async () => {
  await waitForSharedIPBudget({ api: 80, auth: 0, mfa: 0 });
  const budget = await one(
    pool,
    "select greatest(0,ceil(extract(epoch from expires_at-clock_timestamp())))::int seconds from private.rate_limit_buckets where key_hash=$1 and hits>=22 and expires_at>clock_timestamp()",
    [
      rateLimitKey(
        process.env.RATE_LIMIT_SECRET!,
        "user:message:v1",
        f.people.admin.id,
      ),
    ],
  );
  if (budget?.seconds)
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(60000, (budget.seconds + 1) * 1000)),
    );
  await pool.query(
    "update public.cases set status='resolved' where booking_id=any($1::uuid[])",
    [f.bookings],
  );
  const made = await paidRefundBooking(f);
  b = made.b;
  await pool.query(
    "update public.bookings set status='disputed',payment_provider='local_simulator',payout_status='paused' where id=$1",
    [b.id],
  );
  c = await one(
    pool,
    "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'dispute','Private original case narrative') returning *",
    [b.id, f.people.requester.id],
  );
}, 65000);
afterAll(async () => {
  for (const id of orgs) {
    await pool.query(
      "update public.jobs set organisation_id=null where organisation_id=$1",
      [id],
    );
    await pool.query("delete from public.organisations where id=$1", [id]);
  }
  if (f) await cleanupRefundFixture(f);
  await runtime.end();
});
it("creates a private versioned request with the provisional 72-hour deadline and neutral financial state", async () => {
  const r = await requested();
  expect(r.status).toBe("awaiting");
  expect(
    new Date(r.due_at).getTime() - new Date(r.created_at).getTime(),
  ).toBeGreaterThan(71.9 * 3600000);
  expect((await current()).review_version).toBe(2);
  expect((await current()).status).toBe("reviewing");
  expect(
    await one(
      pool,
      "select status,payment_status,payout_status from public.bookings where id=$1",
      [b.id],
    ),
  ).toEqual({
    status: "disputed",
    payment_status: "paid",
    payout_status: "paused",
  });
  const e = (await ev("dispute.evidence_requested"))[0];
  expect(e.recipient_ids).toEqual([f.people.practitioner.id]);
  expect(e.metadata).toEqual({ request_id: r.id, request_revision: 1 });
});
it("isolates addressed private questions and responses from the opposing reporter", async () => {
  const r = await requested();
  expect((await view("practitioner")).data.requests[0].question).toBe(question);
  expect((await view("requester")).data.requests).toEqual([]);
  expect((await reply(r)).status).toBe(200);
  expect((await view()).data.requests[0].response).toBe(response);
  expect(JSON.stringify((await view("requester")).data)).not.toContain(
    response,
  );
});
for (const [who, status] of [
  ["requester", 403],
  ["practitioner", 403],
  ["password", 403],
  ["anonymous", 401],
] as const)
  it(`denies request creation to ${who}`, async () => {
    expect(
      (
        await api(`/admin/cases/${c.id}/evidence`, who, {
          respondent_id: f.people.practitioner.id,
          request_key: randomUUID(),
          review_version: 1,
          question,
        })
      ).status,
    ).toBe(status);
    expect(await ev("dispute.evidence_requested")).toEqual([]);
  });
it("rejects unrelated recipients and unauthorized readers or replies", async () => {
  expect((await ask("manager")).status).toBe(409);
  const r = await requested();
  expect((await view("manager")).status).toBe(403);
  expect((await reply(r, "requester")).status).toBe(404);
  expect((await reply(r, "admin")).status).toBe(404);
  expect((await view("password")).status).toBe(403);
});
it("deduplicates concurrent identical request keys and rejects changed payload reuse", async () => {
  const key = randomUUID(),
    v = (await current()).review_version;
  const results = await Promise.all([
    ask("practitioner", key, v),
    ask("practitioner", key, v),
  ]);
  expect(results.map((x) => x.status)).toEqual([200, 200]);
  expect(results[0].data.id).toBe(results[1].data.id);
  expect(await ev("dispute.evidence_requested")).toHaveLength(1);
  expect(
    (
      await api(`/admin/cases/${c.id}/evidence`, "admin", {
        respondent_id: f.people.requester.id,
        request_key: key,
        review_version: v,
        question,
      })
    ).status,
  ).toBe(409);
});
it("serializes competing requests and rejects stale case review versions", async () => {
  const v = (await current()).review_version;
  const results = await Promise.all([
    ask("practitioner", randomUUID(), v),
    ask("practitioner", randomUUID(), v),
  ]);
  expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
  expect((await ask("requester", randomUUID(), v)).status).toBe(409);
});
it("keeps an outstanding first request valid when another participant is requested", async () => {
  const r = await requested();
  const first = (await ev("dispute.evidence_requested"))[0];
  await requested("requester");
  expect(
    await caseEvidenceContext(pool, first, f.people.practitioner.id),
  ).not.toBeNull();
  expect((await reply(r)).status).toBe(200);
  expect((await view("requester")).data.requests[0].status).toBe("awaiting");
});
it("deduplicates concurrent identical replies, rejects edits and suppresses stale request delivery", async () => {
  const r = await requested(),
    event = (await ev("dispute.evidence_requested"))[0];
  const results = await Promise.all([reply(r), reply(r)]);
  expect(results.map((x) => x.status)).toEqual([200, 200]);
  expect(await ev("dispute.evidence_received")).toHaveLength(1);
  expect(
    (
      await reply(
        r,
        "practitioner",
        "Different private response after submission",
      )
    ).status,
  ).toBe(409);
  expect(
    await caseEvidenceContext(pool, event, f.people.practitioner.id),
  ).toBeNull();
});
it("withdraws idempotently, blocks replies and sends one withdrawal event", async () => {
  const r = await requested();
  expect((await withdraw(r)).status).toBe(200);
  expect((await withdraw(r)).status).toBe(200);
  expect((await reply(r)).status).toBe(409);
  const es = await ev("dispute.evidence_withdrawn");
  expect(es).toHaveLength(1);
  expect(
    await caseEvidenceContext(pool, es[0], f.people.practitioner.id),
  ).not.toBeNull();
});
it("serializes withdrawal against reply without losing an accepted response", async () => {
  const r = await requested();
  const results = await Promise.all([reply(r), withdraw(r)]);
  expect(results.filter((x) => x.status === 200)).toHaveLength(1);
  expect(results.filter((x) => x.status === 409)).toHaveLength(1);
  expect(
    (
      await one(
        pool,
        "select status from private.case_evidence_requests where id=$1",
        [r.id],
      )
    ).status,
  ).toMatch(/answered|withdrawn/);
});
it("retains late reply access without changing payment or closing the case", async () => {
  const r = await requested();
  await due(r, -1);
  expect((await reply(r)).status).toBe(200);
  expect((await current()).status).toBe("reviewing");
  expect(
    (
      await one(
        pool,
        "select payment_status from public.bookings where id=$1",
        [b.id],
      )
    ).payment_status,
  ).toBe("paid");
});
it("emits each deadline phase once and invalidates the earlier phase at dispatch", async () => {
  const r = await requested();
  await due(r, 12);
  await Promise.all([
    transaction(scheduleCaseEvidence),
    transaction(scheduleCaseEvidence),
  ]);
  let es = await ev("dispute.deadline_reminder");
  expect(es).toHaveLength(1);
  expect(es[0].metadata.deadline_phase).toBe("due_soon");
  expect(
    await caseEvidenceContext(pool, es[0], f.people.practitioner.id),
  ).not.toBeNull();
  await due(r, -1);
  await transaction(scheduleCaseEvidence);
  await transaction(scheduleCaseEvidence);
  es = await ev("dispute.deadline_reminder");
  expect(es).toHaveLength(2);
  expect(
    await caseEvidenceContext(pool, es[0], f.people.practitioner.id),
  ).toBeNull();
  expect(
    await caseEvidenceContext(pool, es[1], f.people.admin.id),
  ).not.toBeNull();
});
it("uses exact deadline boundaries", () => {
  const now = "2026-12-03T12:00:00Z";
  expect(evidenceDeadlinePhase("2026-12-04T12:00:00Z", now)).toBe("due_soon");
  expect(evidenceDeadlinePhase("2026-12-04T12:00:01Z", now)).toBeNull();
  expect(evidenceDeadlinePhase(now, now)).toBe("overdue");
});
it("does not let completed reminder receipts starve later due requests", async () => {
  const r = await requested();
  await due(r, 12);
  await transaction(scheduleCaseEvidence);
  const second = await requested("requester");
  await due(second, 13);
  await transaction(scheduleCaseEvidence);
  expect(await ev("dispute.deadline_reminder")).toHaveLength(2);
});
it("rolls back a reminder receipt when outbox persistence fails", async () => {
  const r = await requested();
  const tx = await pool.connect();
  try {
    await tx.query("begin");
    await tx.query("select id from public.cases where id=$1 for update", [
      c.id,
    ]);
    await tx.query(
      "update private.case_evidence_requests set created_at=clock_timestamp()-interval '5 days',due_at=clock_timestamp()+interval '12 hours' where id=$1",
      [r.id],
    );
    await tx.query(
      `alter table private.outbox add constraint qa_case_evidence_failure check(resource_id<>'${c.id}'::uuid) not valid`,
    );
    await expect(scheduleCaseEvidence(tx)).rejects.toThrow();
    await tx.query("rollback");
  } finally {
    tx.release();
  }
  expect(await ev("dispute.deadline_reminder")).toHaveLength(0);
  expect(
    await rows(
      pool,
      "select * from private.case_evidence_reminders where request_id=$1",
      [r.id],
    ),
  ).toHaveLength(0);
  await due(r, 12);
  await transaction(scheduleCaseEvidence);
  expect(await ev("dispute.deadline_reminder")).toHaveLength(1);
});

it("requires current membership for an additional manager and rejects revoked request access", async () => {
  const org = await one(
    pool,
    "insert into public.organisations(name,county) values('Evidence QA','Dublin') returning id",
  );
  orgs.push(org.id);
  await pool.query("update public.jobs set organisation_id=$2 where id=$1", [
    b.job_id,
    org.id,
  ]);
  await pool.query("insert into public.memberships values($1,$2,'manager')", [
    org.id,
    f.people.manager.id,
  ]);
  const r = await requested("manager"),
    e = (await ev("dispute.evidence_requested"))[0];
  expect((await view("manager")).data.requests).toHaveLength(1);
  await pool.query(
    "delete from public.memberships where organisation_id=$1 and user_id=$2",
    [org.id, f.people.manager.id],
  );
  expect((await view("manager")).status).toBe(403);
  expect((await reply(r, "manager")).status).toBe(403);
  expect(await caseEvidenceContext(pool, e, f.people.manager.id)).toBeNull();
});
it("suppresses inactive respondents and fails new replies after suspension", async () => {
  const r = await requested(),
    e = (await ev("dispute.evidence_requested"))[0];
  try {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [f.people.practitioner.id],
    );
    expect((await reply(r)).status).toBe(403);
    expect(
      await caseEvidenceContext(pool, e, f.people.practitioner.id),
    ).toBeNull();
    expect(
      await caseEvidenceContext(
        pool,
        {
          ...e,
          recipient_ids: [f.people.admin.id],
          event_type: "dispute.deadline_reminder",
          metadata: { ...e.metadata, deadline_phase: "overdue" },
        },
        f.people.admin.id,
      ),
    ).toBeNull();
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.practitioner.id],
    );
  }
});
it("requires fresh evidence review and no outstanding requests before admin resolution", async () => {
  const r = await requested();
  const resolve = (v?: number) =>
    api(`/admin/cases/${c.id}`, "admin", {
      action: "resume",
      resolution: "Reviewed the supplied private evidence and resumed cover.",
      ...(v ? { review_version: v } : {}),
    });
  expect((await resolve()).status).toBe(409);
  expect((await resolve((await current()).review_version)).status).toBe(409);
  const old = (await current()).review_version;
  expect((await reply(r)).status).toBe(200);
  expect((await resolve(old)).status).toBe(409);
  expect((await resolve((await current()).review_version)).status).toBe(200);
  expect((await view("practitioner")).data.requests[0].response).toBe(response);
  expect((await view("practitioner")).data.can_respond).toBe(false);
});
it("exports only the account addressed evidence and keeps bodies out of notification payloads", async () => {
  const r = await requested();
  await reply(r);
  const own = JSON.parse(
    (await buildAccountExport(pool, f.people.practitioner.id)).payload,
  );
  const other = JSON.parse(
    (await buildAccountExport(pool, f.people.requester.id)).payload,
  );
  expect(
    own.sections.case_evidence.find((r: any) => r.case_id === c.id).response,
  ).toBe(response);
  expect(
    other.sections.case_evidence.filter((r: any) => r.case_id === c.id),
  ).toEqual([]);
  for (const e of await rows(
    pool,
    "select * from private.outbox where resource_id=$1",
    [c.id],
  )) {
    expect(JSON.stringify(e)).not.toContain(question);
    expect(JSON.stringify(e)).not.toContain(response);
  }
});
it("preserves exact inbox/email captures and native booking links for request and response", async () => {
  const r = await requested();
  let e = (await ev("dispute.evidence_requested"))[0];
  const cap = await waitForNotificationCapture(e.id, f.people.practitioner.id);
  expect(
    await canReceive(
      pool,
      {
        ...cap.delivery,
        event_id: e.id,
        user_id: f.people.practitioner.id,
        email: f.people.practitioner.email,
      },
      "email",
    ),
  ).toBe(true);
  expect(cap.delivery.href).toBe(`/bookings/${b.id}`);
  expect(mobileNotificationRoute(cap.delivery.href)).not.toBeNull();
  const mail = await fetch(
    `http://127.0.0.1:55424/api/v1/message/${cap.captureId}`,
  );
  expect(await mail.text()).not.toContain(question);
  await reply(r);
  expect(
    await canReceive(
      pool,
      {
        ...cap.delivery,
        event_id: e.id,
        user_id: f.people.practitioner.id,
        email: f.people.practitioner.email,
      },
      "push",
    ),
  ).toBe(false);
  e = (await ev("dispute.evidence_received"))[0];
  for (const who of ["practitioner", "admin"]) {
    const got = await waitForNotificationCapture(e.id, f.people[who].id);
    expect(got.delivery.body).not.toContain(response);
  }
}, 60000);
it("denies browser roles and restricts runtime history mutation", async () => {
  for (const role of ["anon", "authenticated"])
    expect(
      (
        await one(
          pool,
          "select has_table_privilege($1,'private.case_evidence_requests','select') allowed",
          [role],
        )
      ).allowed,
    ).toBe(false);
  const r = await requested();
  await expect(
    runtime.query("delete from private.case_evidence_requests where id=$1", [
      r.id,
    ]),
  ).rejects.toThrow();
  await expect(
    runtime.query(
      "update private.case_evidence_requests set question='Tampered private question' where id=$1",
      [r.id],
    ),
  ).rejects.toThrow();
  expect(
    (
      await one(
        pool,
        "select question from private.case_evidence_requests where id=$1",
        [r.id],
      )
    ).question,
  ).toBe(question);
});

it("paginates private history without exposing the other respondent", async () => {
  for (let i = 0; i < 24; i++)
    await pool.query(
      `insert into private.case_evidence_requests(case_id,respondent_id,requested_by,request_key,question,response,status,due_at,responded_at,policy_version) values($1,$2,$3,$4,$5,$6,'answered',clock_timestamp()+interval '72 hours',clock_timestamp(),'draft-case-evidence-v1')`,
      [
        c.id,
        i === 23 ? f.people.requester.id : f.people.practitioner.id,
        f.people.admin.id,
        randomUUID(),
        question + " " + i,
        response,
      ],
    );
  const first = (await view("practitioner")).data,
    second = (await view("practitioner", 2)).data;
  expect(first.requests).toHaveLength(20);
  expect(first.has_more).toBe(true);
  expect(second.requests).toHaveLength(3);
  expect(second.has_more).toBe(false);
  expect(
    new Set([...first.requests, ...second.requests].map((r) => r.id)).size,
  ).toBe(23);
  expect((await view("requester")).data.requests).toHaveLength(1);
});

it("serializes a manager reply against membership revocation", async () => {
  const org = await one(
    pool,
    "insert into public.organisations(name,county) values('Evidence race QA','Dublin') returning id",
  );
  orgs.push(org.id);
  await pool.query("update public.jobs set organisation_id=$2 where id=$1", [
    b.job_id,
    org.id,
  ]);
  await pool.query("insert into public.memberships values($1,$2,'manager')", [
    org.id,
    f.people.manager.id,
  ]);
  const r = await requested("manager"),
    tx = await pool.connect();
  let pending: ReturnType<typeof reply> | undefined;
  try {
    await tx.query("begin");
    const pid = (await tx.query("select pg_backend_pid() pid")).rows[0].pid;
    await tx.query(
      "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
      [org.id, f.people.manager.id],
    );
    pending = reply(r, "manager");
    await expect
      .poll(
        async () =>
          Number(
            (
              await one(
                pool,
                "select count(*) n from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
                [pid],
              )
            ).n,
          ),
        { timeout: 5000 },
      )
      .toBeGreaterThan(0);
    await tx.query("commit");
    expect((await pending).status).toBe(409);
  } finally {
    await tx.query("rollback");
    tx.release();
    if (pending) await pending;
  }
  expect(
    (
      await one(
        pool,
        "select response from private.case_evidence_requests where id=$1",
        [r.id],
      )
    ).response,
  ).toBeNull();
});
