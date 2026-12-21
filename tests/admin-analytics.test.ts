import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one } from "../apps/api/src/db.ts";
import { readAdminAnalytics } from "../apps/api/src/admin-analytics.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";

let f: RefundFixture, before: any, paid: any;
const range = { from: "2025-03-30", to: "2025-03-30" }; // Dublin's 23-hour spring DST day.
async function request(
  query = new URLSearchParams(range).toString(),
  who = "admin",
) {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/admin/analytics?${query}`,
    { headers: who ? { Authorization: `Bearer ${f.people[who].token}` } : {} },
  );
  return { status: r.status, headers: r.headers, data: await r.json() };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 70, auth: 4, mfa: 3 });
  before = await readAdminAnalytics(range);
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set created_at='2025-03-30T00:00:00Z' where id=$1",
    [f.people.practitioner.id],
  );
  await pool.query(
    "update public.profiles set created_at='2025-03-29T23:59:59Z' where id=$1",
    [f.people.requester.id],
  );
  await pool.query(
    "update public.profiles set created_at='2025-03-30T23:00:00Z' where id=$1",
    [f.people.admin.id],
  );
  paid = await paidRefundBooking(f);
  await pool.query(
    "update public.jobs set created_at='2025-03-30T22:59:59Z' where id=$1",
    [paid.j.id],
  );
  await pool.query(
    "update public.bookings set created_at='2025-03-30T12:00:00Z' where id=$1",
    [paid.b.id],
  );
  const outside = await paidRefundBooking(f);
  await pool.query(
    "update public.jobs set created_at='2025-03-30T23:00:00Z' where id=$1",
    [outside.j.id],
  );
  await pool.query(
    "update public.bookings set created_at='2025-03-30T13:00:00Z' where id=$1",
    [outside.b.id],
  );
  for (const [cover, quoted] of [
    ["fixture", true],
    ["fixture", false],
    ["seasonal", false],
  ] as const) {
    const j = await one(
      pool,
      "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status,created_at) values($1,$1,'Analytics synthetic job','Rugby','Cork','Synthetic venue',now()+interval '70 days',now()+interval '70 days',now()+interval '80 days',$2,'open','2025-03-30T01:30:00Z') returning *",
      [f.people.requester.id, cover],
    );
    f.jobs.push(j.id);
    if (quoted)
      for (const person of [f.people.practitioner, f.people.admin])
        await pool.query(
          "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,16000,'Synthetic quote',$3)",
          [j.id, person.id, j.version],
        );
  }
}, 65000);
afterAll(async () => {
  if (f) await cleanupRefundFixture(f);
  await pool.end();
}, 30000);
it("requires current MFA admin and returns only aggregate records with no-store caching and an audit receipt", async () => {
  for (const who of ["", "password", "practitioner"])
    expect((await request(undefined, who)).status).toBe(who ? 403 : 401);
  const r = await request();
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  for (const p of [f.people.practitioner, f.people.requester, f.people.admin]) {
    expect(JSON.stringify(r.data)).not.toContain(p.id);
    expect(JSON.stringify(r.data)).not.toContain(p.email);
  }
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.audit where actor_id=$1 and event='staff.protected_read' and detail->>'scope'='admin_analytics'",
        [f.people.admin.id],
      )
    ).n,
  ).toBeGreaterThan(0);
});
it("uses Dublin midnight bounds on a 23-hour DST day and separates fixture and advert creation", async () => {
  const r = await request();
  expect(r.data.timezone).toBe("Europe/Dublin");
  expect(r.data.daily).toHaveLength(1);
  expect(r.data.daily[0].day).toBe("2025-03-30");
  for (const [key, delta] of Object.entries({
    accounts: 1,
    practitioners: 1,
    jobs: 4,
    fixtures: 3,
    adverts: 1,
    bookings: 2,
  }))
    expect(r.data.totals[key] - before.totals[key], key).toBe(delta);
  expect(r.data.daily[0].jobs).toBe(r.data.totals.jobs);
  expect(r.data.counties.reduce((sum: number, c: any) => sum + c.jobs, 0)).toBe(
    r.data.totals.jobs,
  );
  expect(
    r.data.counties.find((c: any) => c.county === "Cork").jobs -
      (before.counties.find((c: any) => c.county === "Cork")?.jobs || 0),
  ).toBe(3);
});
it("counts job outcomes once, includes later quotes, excludes out-of-cohort payments, and retains refunded conversions", async () => {
  const r = await request();
  expect(r.data.cohort.fixtures - before.cohort.fixtures).toBe(3);
  expect(r.data.cohort.with_quotes - before.cohort.with_quotes).toBe(2);
  expect(
    r.data.cohort.with_paid_booking - before.cohort.with_paid_booking,
  ).toBe(1);
  await pool.query(
    "update public.bookings set payment_status='refunded' where id=$1",
    [paid.b.id],
  );
  expect((await request()).data.cohort).toEqual(r.data.cohort);
});
it("fills missing calendar days, handles the 25-hour autumn day and bounds report sizes", async () => {
  const r = await request("from=2025-10-25&to=2025-10-27");
  expect(r.status).toBe(200);
  expect(r.data.daily.map((d: any) => d.day)).toEqual([
    "2025-10-25",
    "2025-10-26",
    "2025-10-27",
  ]);
  for (const metric of ["accounts", "jobs", "bookings"])
    expect(r.data.daily.reduce((n: number, d: any) => n + d[metric], 0)).toBe(
      r.data.totals[metric],
    );
  expect(
    (await request("from=2024-01-01&to=2024-12-31")).data.daily,
  ).toHaveLength(366);
  for (const q of [
    "from=2025-02-30",
    "from=0000-01-01&to=0000-01-02",
    "from=2025-04-02&to=2025-04-01",
    "from=2024-01-01&to=2025-01-01",
    "to=2099-01-01",
    "county=Dublin",
    "from=bad",
    "from=2025-01-01&from=2025-01-02",
  ])
    expect((await request(q)).status, q).toBe(400);
});
it("shows an empty historical range without invented activity while keeping current snapshot independent", async () => {
  const empty = await request("from=1900-01-01&to=1900-01-02");
  expect(empty.data.totals).toEqual({
    accounts: 0,
    practitioners: 0,
    jobs: 0,
    fixtures: 0,
    adverts: 0,
    bookings: 0,
  });
  expect(empty.data.cohort).toEqual({
    fixtures: 0,
    with_quotes: 0,
    with_paid_booking: 0,
  });
  expect(empty.data.counties).toEqual([]);
  const recent = await request();
  for (const key of ["verified_practitioners", "open_jobs", "open_flags"])
    expect(empty.data.snapshot[key]).toBe(recent.data.snapshot[key]);
});

it("includes both ends of Dublin's 25-hour autumn day and excludes the next midnight", async () => {
  const q = "from=2025-10-26&to=2025-10-26";
  const initial = (await request(q)).data;
  await pool.query(
    "update public.profiles set created_at='2025-10-25T23:00:00Z' where id=$1",
    [f.people.practitioner.id],
  );
  await pool.query(
    "update public.profiles set created_at='2025-10-26T23:59:59Z' where id=$1",
    [f.people.requester.id],
  );
  await pool.query(
    "update public.profiles set created_at='2025-10-27T00:00:00Z' where id=$1",
    [f.people.admin.id],
  );
  const result = (await request(q)).data;
  expect(result.totals.accounts - initial.totals.accounts).toBe(2);
  expect(result.daily).toHaveLength(1);
  expect(result.totals.practitioners - initial.totals.practitioners).toBe(1);
});
