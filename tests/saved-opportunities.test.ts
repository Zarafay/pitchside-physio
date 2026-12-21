import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";

let f: RefundFixture, jobs: any[];
async function call(
  path: string,
  who = "practitioner",
  method = "GET",
  body?: unknown,
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(f.people[who]?.token
        ? { Authorization: `Bearer ${f.people[who].token}` }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
const search = (extra = "") =>
  `/jobs/search?q=${encodeURIComponent(f.tag)}${extra}`;
const save = (id: string, saved: boolean, who = "practitioner") =>
  call(`/jobs/${id}/save`, who, "PATCH", { saved });

beforeAll(async () => {
  await waitForSharedIPBudget();
  f = await createRefundFixture();
  jobs = await rows(
    pool,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status)
    select $1,$1,$2||' opportunity '||n,'Rugby','Dublin','Synthetic ground',
    now()+interval '400 days'+n*interval '1 minute',now()+interval '400 days'+n*interval '1 minute',now()+interval '400 days'+n*interval '1 minute'+interval '2 hours','open'
    from generate_series(1,131) n returning *`,
    [f.people.requester.id, f.tag],
  );
  jobs.sort(
    (a, b) => new Date(a.starts_at).getTime() - new Date(b.starts_at).getTime(),
  );
  f.jobs.push(...jobs.map((j) => j.id));
}, 120_000);
afterAll(async () => {
  try {
    if (f) await cleanupRefundFixture(f);
  } finally {
    await pool.end();
  }
}, 60_000);

it("pages every matching opportunity beyond the legacy hundred-row window without repeats", async () => {
  let cursor: string | null = null;
  const found: string[] = [];
  do {
    const r = await call(
      search(cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""),
      "guest",
    );
    expect(r.status).toBe(200);
    expect(r.data.items.length).toBeLessThanOrEqual(50);
    expect(r.data.items.every((j: any) => j.saved === false)).toBe(true);
    found.push(...r.data.items.map((j: any) => j.id));
    cursor = r.data.next_cursor;
  } while (cursor);
  expect(found).toEqual(jobs.map((j) => j.id));
  expect(new Set(found).size).toBe(131);
});

it("selects saved records before paging and keeps each user's projection private", async () => {
  expect((await save(jobs[130].id, true)).status).toBe(200);
  const own = await call(search("&saved=1"));
  expect(own.data.items.map((j: any) => j.id)).toEqual([jobs[130].id]);
  expect(own.data.items[0].saved).toBe(true);
  expect((await call(search("&saved=1"), "requester")).data.items).toEqual([]);
  expect((await call(search("&saved=1"), "guest")).status).toBe(401);
  expect((await call(`/jobs/${jobs[130].id}`)).data.saved).toBe(true);
  expect((await call(`/jobs/${jobs[130].id}`, "requester")).data.saved).toBe(
    false,
  );
  await save(jobs[130].id, false);
});

it("makes repeated and concurrent desired-state writes idempotent", async () => {
  const id = jobs[0].id;
  const saved = await Promise.all(
    Array.from({ length: 8 }, () => save(id, true)),
  );
  expect(saved.every((r) => r.status === 200 && r.data.saved === true)).toBe(
    true,
  );
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from public.saved_jobs where user_id=$1 and job_id=$2",
        [f.people.practitioner.id, id],
      )
    ).n,
  ).toBe(1);
  const removed = await Promise.all(
    Array.from({ length: 4 }, () => save(id, false)),
  );
  expect(removed.every((r) => r.status === 200 && r.data.saved === false)).toBe(
    true,
  );
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from public.saved_jobs where user_id=$1 and job_id=$2",
        [f.people.practitioner.id, id],
      )
    ).n,
  ).toBe(0);
});

it("retains an atomic legacy toggle while rejecting malformed mutation bodies", async () => {
  const id = jobs[1].id;
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      call(`/jobs/${id}/save`, "practitioner", "POST", {}),
    ),
  );
  expect(results.every((r) => r.status === 200)).toBe(true);
  expect(results.filter((r) => r.data.saved).length).toBe(4);
  expect((await call(`/jobs/${id}`)).data.saved).toBe(false);
  expect(
    (await call(`/jobs/${id}/save`, "practitioner", "PATCH", { saved: "true" }))
      .status,
  ).toBe(400);
  expect(
    (
      await call(`/jobs/${id}/save`, "practitioner", "PATCH", {
        saved: true,
        user_id: f.people.requester.id,
      })
    ).status,
  ).toBe(400);
});

it("binds cursors to the account and filters and rejects malformed pages", async () => {
  const first = await call(search());
  const cursor = encodeURIComponent(first.data.next_cursor);
  expect((await call(search(`&cursor=${cursor}&sport=Soccer`))).status).toBe(
    400,
  );
  expect((await call(search(`&cursor=${cursor}`), "requester")).status).toBe(
    400,
  );
  expect((await call(search("&cursor=broken"))).status).toBe(400);
  expect((await call(search("&saved=yes"))).status).toBe(400);
  expect((await call(search("&type=not-a-type"))).status).toBe(400);
});

it("denies unavailable saves and permits safe removal without a job-existence oracle", async () => {
  const id = jobs[2].id;
  expect((await save(id, true)).status).toBe(200);
  await pool.query("update public.jobs set status='closed' where id=$1", [id]);
  expect((await save(id, true)).status).toBe(404);
  expect(
    (await call(search("&saved=1"))).data.items.some((j: any) => j.id === id),
  ).toBe(false);
  expect(await save(id, false)).toEqual({
    status: 200,
    data: { saved: false },
  });
  expect(await save(randomUUID(), false)).toEqual({
    status: 200,
    data: { saved: false },
  });
  await pool.query("update public.jobs set status='draft' where id=$1", [id]);
  expect((await save(id, true)).status).toBe(404);
  await pool.query("update public.jobs set status='open' where id=$1", [id]);
});

it("rechecks publication state after a concurrent close wins the job lock", async () => {
  const id = jobs[3].id,
    db = await pool.connect();
  let pending: ReturnType<typeof save> | undefined;
  try {
    await db.query("begin");
    const pid = (await db.query("select pg_backend_pid() pid")).rows[0].pid;
    await db.query("select id from public.jobs where id=$1 for update", [id]);
    pending = save(id, true);
    const deadline = Date.now() + 3000;
    let blocked = false;
    while (Date.now() < deadline) {
      blocked = !!(await one(
        pool,
        "select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
        [pid],
      ));
      if (blocked) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(blocked).toBe(true);
    await db.query("update public.jobs set status='closed' where id=$1", [id]);
    await db.query("commit");
    expect((await pending).status).toBe(404);
    expect(
      await one(
        pool,
        "select 1 from public.saved_jobs where user_id=$1 and job_id=$2",
        [f.people.practitioner.id, id],
      ),
    ).toBeUndefined();
  } finally {
    await db.query("rollback");
    db.release();
    if (pending) await pending;
    await pool.query("update public.jobs set status='open' where id=$1", [id]);
  }
}, 10_000);

it("keeps browser roles away from direct saved-list reads and writes", async () => {
  const grants = await rows(
    pool,
    "select r,has_table_privilege(r,'public.saved_jobs','SELECT') can_read,has_table_privilege(r,'public.saved_jobs','INSERT') can_insert from unnest(array['anon','authenticated']) r",
  );
  expect(grants.every((r) => !r.can_read && !r.can_insert)).toBe(true);
});

it("denies guest, suspended and password-only administrator writes", async () => {
  const id = jobs[4].id;
  expect((await save(id, true, "guest")).status).toBe(401);
  expect((await save(id, true, "password")).status).toBe(403);
  try {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [f.people.practitioner.id],
    );
    expect((await save(id, true)).status).toBe(403);
    expect((await call(search("&saved=1"))).status).toBe(403);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.practitioner.id],
    );
  }
  expect(
    await one(
      pool,
      "select 1 from public.saved_jobs where user_id=$1 and job_id=$2",
      [f.people.practitioner.id, id],
    ),
  ).toBeUndefined();
});

it("applies combined search filters before pagination and excludes expired fixtures", async () => {
  const id = jobs[130].id;
  try {
    await pool.query(
      "update public.jobs set county='Wicklow',sport='Soccer' where id=$1",
      [id],
    );
    const result = await call(
      search("&county=Wicklow&sport=Soccer&type=fixture"),
    );
    expect(result.status).toBe(200);
    expect(result.data.items.map((j: any) => j.id)).toEqual([id]);
    expect(result.data.next_cursor).toBeNull();
    expect(result.data.items[0]).not.toHaveProperty("cursor_at");
    expect(
      (await call(search("&county=Wicklow&sport=Rugby"))).data.items,
    ).toEqual([]);
    await pool.query(
      "update public.jobs set starts_at=now()-interval '2 hours',arrival_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' where id=$1",
      [id],
    );
    expect((await call(search("&county=Wicklow"))).data.items).toEqual([]);
    expect((await save(id, true)).status).toBe(404);
  } finally {
    await pool.query(
      "update public.jobs set county=$2,sport=$3,starts_at=$4,arrival_at=$5,ends_at=$6 where id=$1",
      [
        id,
        jobs[130].county,
        jobs[130].sport,
        jobs[130].starts_at,
        jobs[130].arrival_at,
        jobs[130].ends_at,
      ],
    );
  }
});
