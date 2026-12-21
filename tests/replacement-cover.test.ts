import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import { processEvents, deliverEmails } from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { prepareReplacement } from "../apps/api/src/replacement-cover.ts";
import { jobInput } from "../apps/api/src/domain.ts";
import { lockOrganisation } from "../apps/api/src/organisation-lock.ts";
import { totp } from "./helpers/totp.ts";
const people: Record<string, any> = {},
  users: string[] = [],
  jobs: string[] = [],
  bookings: string[] = [];
let org: string;
let primary: any;
let replacementJob: string;
let replacementBooking: string;
const captures = new Set<string>();
async function call(
  path: string,
  who = "practitioner",
  method = "GET",
  body?: any,
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${people[who]?.token || ""}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await r.json();
  if (path === "/jobs" && r.status === 201 && !jobs.includes(data.id))
    jobs.push(data.id);
  return { status: r.status, data };
}
async function fixture() {
  const day = 200 + jobs.length * 3;
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status,description,contact_name,contact_phone) values($1,$2,$3,'Replacement QA original','Rugby','Dublin','Synthetic replacement ground',now()+($4*interval '1 day'),now()+($4*interval '1 day')+interval '2 hours',now()+($4*interval '1 day')-interval '30 minutes','filled','Synthetic fixture requiring qualified cover','PRIVATE ORIGINAL CONTACT','PRIVATE PHONE') returning *",
    [people.owner.id, people.finance.id, org, day],
  );
  jobs.push(j.id);
  const q = await one(
    pool,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,17000,'Practitioner QA','accepted',1) returning id",
    [j.id, people.practitioner.id],
  );
  const b = await one(
    pool,
    "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,payout_status,fee,starts_at,ends_at,identity_revealed_at) values($1,$2,$3,$4,$5,'confirmed','paid','not_eligible',17000,$6,$7,now()) returning *",
    [
      j.id,
      q.id,
      people.owner.id,
      people.practitioner.id,
      people.finance.id,
      j.arrival_at,
      j.ends_at,
    ],
  );
  bookings.push(b.id);
  await pool.query(
    "insert into public.payments(booking_id,payer_id,kind,amount,status,idempotency_key) values($1,$2,'fixture',18500,'paid',$3)",
    [b.id, people.finance.id, `replacement-fixture:${b.id}`],
  );
  return b;
}
async function payload(b: any) {
  const c = await call(`/bookings/${b.id}/replacement-context`);
  expect(c.status).toBe(200);
  return {
    ...c.data.template,
    organisation_id: null,
    cover_type: "fixture",
    contact_name: "Replacement requester",
    replacement: {
      original_booking_id: b.id,
      schedule_version: c.data.schedule_version,
      request_key: randomUUID(),
      authority_confirmed: true,
      payer_acknowledged: true,
      original_review_acknowledged: true,
    },
  };
}
async function receipt(type: string, id: string, uid: string) {
  for (let n = 0; n < 4; n++) {
    await processEvents();
    await deliverEmails();
  }
  return vi.waitFor(
    async () => {
      const d = await one(
        pool,
        "select d.*,n.body,n.href from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.event_type=$1 and e.resource_id=$2 and n.user_id=$3 and d.channel='email'",
        [type, id, uid],
      );
      expect(d?.status).toBe("accepted");
      const ev = await findLocalCapture(d);
      expect(ev.outcome).toBe("matched");
      if (ev.outcome === "matched") captures.add(ev.capture_id);
      return d;
    },
    { timeout: 4000, interval: 50 },
  );
}
beforeAll(() => waitForSharedIPBudget({ api: 160, auth: 15, mfa: 10 }), 65000);
beforeAll(async () => {
  for (const role of [
    "owner",
    "finance",
    "practitioner",
    "candidate",
    "outsider",
    "admin",
  ]) {
    const email = `replacement-${role}-${randomUUID()}@example.test`,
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
      "insert into public.profiles(id,email,full_name,is_admin,is_practitioner,profession,verification_status,sports) values($1,$2,$3,$4,$5,'Physiotherapist','verified',array['Rugby'])",
      [
        id,
        email,
        `Replacement QA ${role}`,
        role === "admin",
        ["practitioner", "candidate"].includes(role),
      ],
    );
    if (["practitioner", "candidate"].includes(role))
      await pool.query(
        "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,'qualification','Synthetic QA','approved','2035-01-01'),($1,'insurance','Synthetic QA','approved','2035-01-01')",
        [id],
      );
    const c = createAuthClient(),
      l = await c.auth.signInWithPassword({ email, password });
    expect(l.error).toBeNull();
    let token = l.data.session!.access_token;
    if (role === "admin") {
      const f = await c.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "Replacement QA",
      });
      expect(f.error).toBeNull();
      const v = await c.auth.mfa.challengeAndVerify({
        factorId: f.data!.id,
        code: totp(f.data!.totp.secret),
      });
      expect(v.error).toBeNull();
      token = v.data!.access_token;
    }
    people[role] = { id, email, token };
  }
  org = (
    await one(
      pool,
      "insert into public.organisations(name,county) values('Replacement QA club','Dublin') returning id",
    )
  ).id;
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner'),($1,$3,'finance')",
    [org, people.owner.id, people.finance.id],
  );
  primary = await fixture();
}, 30000);
afterAll(async () => {
  const refs = [
    ...jobs,
    ...bookings,
    ...(
      await rows(
        pool,
        "select id from private.replacement_requests where original_booking_id=any($1::uuid[])",
        [bookings],
      )
    ).map((r) => r.id),
  ];
  for (const d of await rows(
    pool,
    "select d.* from private.deliveries d left join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=coalesce(n.event_id,d.invitation_event_id) where e.actor_id=any($1::uuid[]) or e.resource_id=any($2::uuid[])",
    [users, refs],
  )) {
    if (d.smtp_message_id) {
      const ev = await findLocalCapture(d);
      if (ev.outcome === "matched") captures.add(ev.capture_id);
    }
  }
  await transaction(async (db) => {
    const es = (
      await rows(
        db,
        "select id from private.outbox where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[]) for update",
        [users, refs],
      )
    ).map((e) => e.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[])) or invitation_event_id=any($1::uuid[])",
      [es],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [es],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($2::uuid[])",
      [users, refs],
    );
    await db.query(
      "delete from private.replacement_requests where original_booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query(
      "delete from public.messages where conversation_id in(select id from public.conversations where job_id=any($1::uuid[]))",
      [jobs],
    );
    await db.query(
      "delete from public.conversation_members where conversation_id in(select id from public.conversations where job_id=any($1::uuid[]))",
      [jobs],
    );
    await db.query(
      "delete from public.conversations where job_id=any($1::uuid[])",
      [jobs],
    );
    for (const t of ["cases", "payments", "reschedule_requests", "reviews"])
      await db.query(
        `delete from public.${t} where booking_id in(select id from public.bookings where job_id=any($1::uuid[]))`,
        [jobs],
      );
    await db.query("delete from public.bookings where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from public.memberships where organisation_id=$1", [
      org,
    ]);
    await db.query("delete from public.organisations where id=$1", [org]);
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
  await pool.end();
}, 30000);
describe("Linked replacement cover and separate financial obligations", () => {
  it("lets the booked practitioner and current requester arrange cover without granting finance, unrelated or admin impersonation rights", async () => {
    for (const role of ["owner", "practitioner"]) {
      const c = await call(`/bookings/${primary.id}/replacement-context`, role);
      expect(c.status).toBe(200);
      expect(JSON.stringify(c.data)).not.toContain("PRIVATE");
    }
    for (const role of ["finance", "outsider", "candidate", "admin"])
      expect(
        (await call(`/bookings/${primary.id}/replacement-context`, role))
          .status,
      ).toBe(403);
  });
  it("requires explicit authority, payer and original-review acknowledgements and unchanged fixture context", async () => {
    const p = await payload(primary);
    for (const key of [
      "authority_confirmed",
      "payer_acknowledged",
      "original_review_acknowledged",
    ])
      expect(
        (
          await call("/jobs", "practitioner", "POST", {
            ...p,
            replacement: { ...p.replacement, [key]: false },
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await call("/jobs", "practitioner", "POST", {
          ...p,
          organisation_id: org,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("/jobs", "practitioner", "POST", {
          ...p,
          venue: "A different place",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("/jobs", "practitioner", "POST", {
          ...p,
          replacement: { ...p.replacement, schedule_version: 100 },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("/jobs", "practitioner", "POST", {
          ...p,
          cover_type: "seasonal",
        })
      ).status,
    ).toBe(400);
  });
  it("deduplicates concurrent publication and atomically opens original review without changing its payment or payer", async () => {
    await pool.query(
      "update public.jobs set venue_latitude=53.35,venue_longitude=-6.26 where id=$1",
      [primary.job_id],
    );
    const p = await payload(primary);
    const [a, b] = await Promise.all([
      call("/jobs", "practitioner", "POST", p),
      call("/jobs", "practitioner", "POST", p),
    ]);
    expect(a.status, a.data.error).toBe(201);
    expect(b.status, b.data.error).toBe(201);
    expect(b.data.id).toBe(a.data.id);
    replacementJob = a.data.id;
    expect(a.data).toMatchObject({
      venue_latitude: 53.35,
      venue_longitude: -6.26,
    });
    const { venue_latitude, venue_longitude, ...legacyData } =
      jobInput.parse(p);
    const legacyHash = createHash("sha256")
      .update(
        JSON.stringify({
          data: legacyData,
          context: null,
          version: p.replacement.schedule_version,
        }),
      )
      .digest("hex");
    expect(
      (
        await one(
          pool,
          "select input_hash from private.replacement_requests where job_id=$1",
          [a.data.id],
        )
      ).input_hash,
    ).toBe(legacyHash);
    expect(JSON.stringify(a.data)).not.toContain(primary.id);
    const original = await one(
      pool,
      "select * from public.bookings where id=$1",
      [primary.id],
    );
    expect(original).toMatchObject({
      status: "disputed",
      payment_status: "paid",
      payer_id: people.finance.id,
      payout_status: "paused",
    });
    expect(
      (
        await one(pool, "select payer_id from public.jobs where id=$1", [
          replacementJob,
        ])
      ).payer_id,
    ).toBe(people.practitioner.id);
    expect(
      (
        await call("/jobs", "practitioner", "POST", {
          ...p,
          title: "Changed request title",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call("/jobs", "practitioner", "POST", {
          ...p,
          replacement: { ...p.replacement, request_key: randomUUID() },
        })
      ).status,
    ).toBe(409);
    const r = await one(
      pool,
      "select * from private.replacement_requests where job_id=$1",
      [replacementJob],
    );
    const discovery = await receipt(
      "replacement.match_found",
      replacementJob,
      people.candidate.id,
    );
    expect(discovery.href).toBe(`/jobs/${replacementJob}`);
    expect(discovery.body).not.toContain(primary.id);
    expect(discovery.body).not.toContain(people.practitioner.email);
    const ownExport = JSON.parse(
      (await buildAccountExport(pool, people.practitioner.id)).payload,
    );
    expect(
      ownExport.sections.replacement_requests.map((x: any) => x.id),
    ).toContain(r.id);
    const otherExport = JSON.parse(
      (await buildAccountExport(pool, people.candidate.id)).payload,
    );
    expect(otherExport.sections.replacement_requests).toEqual([]);
    const grants = await one(
      pool,
      "select has_table_privilege('authenticated','private.replacement_requests','SELECT') exposed,has_table_privilege('pitchside_api','private.replacement_requests','UPDATE') mutable,has_table_privilege('pitchside_api','private.replacement_requests','DELETE') deletable",
    );
    expect(grants).toEqual({
      exposed: false,
      mutable: false,
      deletable: false,
    });
    const d = await receipt("replacement.requested", r.id, people.finance.id);
    expect(d.href).toBe(`/bookings/${primary.id}`);
    expect(d.body).toContain("No original refund");
    expect(d.body).not.toContain(people.practitioner.email);
    expect(
      (await call(`/jobs/${replacementJob}`, "outsider")).data
        .original_booking_id,
    ).toBeUndefined();
  });
  it("prevents time/location drift and original resumption while a replacement search is active", async () => {
    expect(
      (
        await call(`/jobs/${replacementJob}`, "practitioner", "PATCH", {
          venue: "Another synthetic ground",
        })
      ).status,
    ).toBe(409);
    const c = await one(
      pool,
      "select id from public.cases where booking_id=$1 and status='open'",
      [primary.id],
    );
    const r = await call(`/admin/cases/${c.id}`, "admin", "POST", {
      action: "resume",
      resolution: "Cannot resume while replacement remains active",
    });
    expect(r.status).toBe(409);
  });
  it("confirms a separately paid replacement through normal quoting and sends one confirmation without refunding the original", async () => {
    const q = await call(
      `/jobs/${replacementJob}/quotes`,
      "candidate",
      "POST",
      { amount: 19000, message: "Replacement quote" },
    );
    expect(q.status, q.data.error).toBe(201);
    const selected = await call(
      `/quotes/${q.data.id}/select`,
      "practitioner",
      "POST",
      { version: 1 },
    );
    expect(selected.status, selected.data.error).toBe(200);
    replacementBooking = selected.data.id;
    bookings.push(replacementBooking);
    const paid = await call(
      `/bookings/${replacementBooking}/pay`,
      "practitioner",
      "POST",
      { simulate: true },
    );
    expect(paid.status, paid.data.error).toBe(200);
    await call(`/bookings/${replacementBooking}/pay`, "practitioner", "POST", {
      simulate: true,
    });
    const r = await one(
      pool,
      "select * from private.replacement_requests where job_id=$1",
      [replacementJob],
    );
    expect(r).toMatchObject({
      status: "confirmed",
      confirmed_booking_id: replacementBooking,
    });
    await receipt("replacement.confirmed", r.id, people.owner.id);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='replacement.confirmed'",
          [r.id],
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where booking_id=$1 and kind='refund'",
          [primary.id],
        )
      ).n,
    ).toBe(0);
    expect(
      (
        await one(pool, "select status from public.bookings where id=$1", [
          primary.id,
        ])
      ).status,
    ).toBe("disputed");
  });
  it("denies paid-listing removal and linked fixture rescheduling without exposing the old participant to the new provider", async () => {
    expect(
      (
        await call(`/admin/jobs/${replacementJob}/remove`, "admin", "POST", {
          reason: "Synthetic moderation must not bypass booking settlement",
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(
          `/bookings/${replacementBooking}/reschedule`,
          "candidate",
          "POST",
          {
            starts_at: new Date(Date.now() + 300 * 86400000).toISOString(),
            ends_at: new Date(
              Date.now() + 300 * 86400000 + 7200000,
            ).toISOString(),
          },
        )
      ).status,
    ).toBe(409);
    const detail = await call(`/bookings/${replacementBooking}`, "candidate");
    expect(detail.data.can_reschedule).toBe(false);
    expect(JSON.stringify(detail.data)).not.toContain(primary.id);
    expect((await call(`/bookings/${primary.id}`, "candidate")).status).toBe(
      403,
    );
    // Defensive same-status settlement regression. A stale closed advert with a
    // live booking must retain its link until actual booking cancellation.
    await pool.query("update public.jobs set status='closed' where id=$1", [
      replacementJob,
    ]);
    expect(
      (
        await one(
          pool,
          "select status from private.replacement_requests where job_id=$1",
          [replacementJob],
        )
      ).status,
    ).toBe("confirmed");
  });
  it("settles original cancellation independently and withdraws the link only after replacement cancellation settles", async () => {
    const c = await one(
      pool,
      "select id from public.cases where booking_id=$1 and status<>'resolved'",
      [primary.id],
    );
    expect(
      (
        await call(`/admin/cases/${c.id}`, "admin", "POST", {
          action: "cancel_refund",
          resolution: "Original cancellation reviewed independently",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await one(
          pool,
          "select payment_status from public.bookings where id=$1",
          [replacementBooking],
        )
      ).payment_status,
    ).toBe("paid");
    expect(
      (
        await call(
          `/bookings/${replacementBooking}/cases`,
          "practitioner",
          "POST",
          {
            category: "cancellation",
            description: "Replacement fixture also cancelled by agreement",
          },
        )
      ).status,
    ).toBe(200);
    const c2 = await one(
      pool,
      "select id from public.cases where booking_id=$1 and status<>'resolved'",
      [replacementBooking],
    );
    expect(
      (
        await call(`/admin/cases/${c2.id}`, "admin", "POST", {
          action: "cancel_refund",
          resolution: "Replacement cancellation settled separately",
        })
      ).status,
    ).toBe(200);
    const r = await one(
      pool,
      "select * from private.replacement_requests where job_id=$1",
      [replacementJob],
    );
    expect(r.status).toBe("withdrawn");
    await receipt("replacement.withdrawn", r.id, people.practitioner.id);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where booking_id=any($1::uuid[]) and kind='refund'",
          [[primary.id, replacementBooking]],
        )
      ).n,
    ).toBe(2);
    // A fully cancelled original can start another search without claiming
    // that its already settled booking has newly entered cancellation review.
    const again = await call(
      "/jobs",
      "practitioner",
      "POST",
      await payload(primary),
    );
    expect(again.status, again.data.error).toBe(201);
    const next = await one(
      pool,
      "select id from private.replacement_requests where job_id=$1",
      [again.data.id],
    );
    const mail = await receipt(
      "replacement.requested",
      next.id,
      people.finance.id,
    );
    expect(mail.body).toContain("already cancelled");
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.cases where booking_id=$1 and status<>'resolved'",
          [primary.id],
        )
      ).n,
    ).toBe(0);
    expect(
      (await call(`/jobs/${again.data.id}/close`, "practitioner", "POST", {}))
        .status,
    ).toBe(200);
  });
  it("serializes competing request keys into one original cancellation review", async () => {
    const b = await fixture(),
      p = await payload(b);
    const results = await Promise.all([
      call("/jobs", "practitioner", "POST", p),
      call("/jobs", "practitioner", "POST", {
        ...p,
        replacement: { ...p.replacement, request_key: randomUUID() },
      }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.replacement_requests where original_booking_id=$1",
          [b.id],
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.cases where booking_id=$1",
          [b.id],
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await call(
          `/jobs/${results.find((r) => r.status === 201)!.data.id}/close`,
          "practitioner",
          "POST",
          {},
        )
      ).status,
    ).toBe(200);
  });
  it("rolls back replacement, original review and payout hold when its event cannot be persisted", async () => {
    const b = await fixture(),
      p = await payload(b);
    try {
      await pool.query(
        `alter table private.outbox add constraint qa_replacement_event_failure check(event_type<>'replacement.requested' or actor_id is distinct from '${people.practitioner.id}'::uuid) not valid`,
      );
      expect((await call("/jobs", "practitioner", "POST", p)).status).toBe(500);
      expect(
        await one(
          pool,
          "select status,payout_status from public.bookings where id=$1",
          [b.id],
        ),
      ).toMatchObject({ status: "confirmed", payout_status: "not_eligible" });
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from public.cases where booking_id=$1",
            [b.id],
          )
        ).n,
      ).toBe(0);
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from private.replacement_requests where original_booking_id=$1",
            [b.id],
          )
        ).n,
      ).toBe(0);
      expect(
        (
          await one(
            pool,
            "select count(*)::int n from public.jobs where owner_id=$1 and starts_at=$2",
            [people.practitioner.id, p.starts_at],
          )
        ).n,
      ).toBe(0);
    } finally {
      await pool.query(
        "alter table private.outbox drop constraint if exists qa_replacement_event_failure",
      );
    }
  });
  it("waits for original-club revocation before authorizing a personal replacement request", async () => {
    const b = await fixture(),
      p = await payload(b);
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'manager')",
      [org, people.outsider.id],
    );
    const a = await pool.connect(),
      contender = await pool.connect();
    let pending: Promise<any> | undefined;
    try {
      await a.query("begin");
      await lockOrganisation(a, org);
      await a.query(
        "update public.memberships set role='finance' where organisation_id=$1 and user_id=$2",
        [org, people.outsider.id],
      );
      await contender.query("begin");
      const pid = (await one(contender, "select pg_backend_pid() pid")).pid;
      const u = await one(
        contender,
        "select * from public.profiles where id=$1",
        [people.outsider.id],
      );
      pending = prepareReplacement(
        contender,
        u,
        p.replacement,
        jobInput.parse(p),
        null,
      ).then(
        () => ({ allowed: true }),
        (e) => ({ allowed: false, status: e.status }),
      );
      await vi.waitFor(
        async () =>
          expect(
            (
              await one(
                a,
                "select cardinality(pg_blocking_pids($1))>0 blocked",
                [pid],
              )
            ).blocked,
          ).toBe(true),
        { timeout: 2000, interval: 25 },
      );
      await a.query("commit");
      expect(await pending).toEqual({ allowed: false, status: 403 });
    } finally {
      await a.query("rollback");
      a.release();
      if (pending) await pending;
      await contender.query("rollback");
      contender.release();
      await pool.query(
        "delete from public.memberships where organisation_id=$1 and user_id=$2",
        [org, people.outsider.id],
      );
    }
  });
  it("closes an unpaid search through the normal request workflow and then permits audited original resumption", async () => {
    const b = await fixture(),
      p = await payload(b);
    const j = await call("/jobs", "practitioner", "POST", p);
    expect(j.status, j.data.error).toBe(201);
    expect(
      (await call(`/jobs/${j.data.id}/close`, "practitioner", "POST", {}))
        .status,
    ).toBe(200);
    const r = await one(
      pool,
      "select * from private.replacement_requests where job_id=$1",
      [j.data.id],
    );
    expect(r.status).toBe("withdrawn");
    await receipt("replacement.withdrawn", r.id, people.owner.id);
    const c = await one(
      pool,
      "select id from public.cases where booking_id=$1 and status<>'resolved'",
      [b.id],
    );
    expect(
      (
        await call(`/admin/cases/${c.id}`, "admin", "POST", {
          action: "resume",
          resolution: "Replacement withdrawn and original cover restored",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await one(pool, "select status from public.bookings where id=$1", [
          b.id,
        ])
      ).status,
    ).toBe("confirmed");
  });
});
