import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
let f: RefundFixture, badge: string, other: string;
const extraUsers: string[] = [];
const rules = [
  { metric: "completed_bookings", minimum: 1 },
  { metric: "review_count", minimum: 1 },
  { metric: "average_rating", minimum: 4.9 },
];
async function call(path: string, body?: any, who = "admin") {
  const res = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: res.status,
    data: await res.json(),
    cache: res.headers.get("cache-control"),
  };
}
const preview = (overrides: any = {}, who = "admin") =>
  call(
    `admin/badges/${badge}/rules/preview`,
    { revision: 0, automatic: true, rules, ...overrides },
    who,
  );
async function mine(overrides: any = {}) {
  const result = await preview(overrides);
  expect(result.status).toBe(200);
  return result.data.items.find(
    (x: any) => x.user_id === f.people.practitioner.id,
  );
}
async function snapshot() {
  return one(
    pool,
    `select (select to_jsonb(b) from private.marketplace_badges b where id=$1) definition,(select count(*) from private.badge_awards where badge_id=$1) awards,(select count(*) from private.outbox where resource_id in(select id from private.badge_awards where badge_id=$1)) events`,
    [badge],
  );
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 120, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  for (const audience of ["practitioner", "organiser"]) {
    const b = await one(
      pool,
      "insert into private.marketplace_badges(name,description,audience) values($1,'Synthetic review fixture only',$2) returning id",
      [`Review ${audience} ${f.tag}`, audience],
    );
    if (audience === "practitioner") badge = b!.id;
    else other = b!.id;
  }
  const { b } = await paidRefundBooking(f);
  await pool.query(
    "update public.bookings set status='completed' where id=$1",
    [b.id],
  );
  await pool.query(
    "insert into public.reviews(booking_id,author_id,practitioner_id,rating,body,status) values($1,$2,$3,5,'Synthetic rule preview review','published')",
    [b.id, f.people.requester.id, f.people.practitioner.id],
  );
}, 65000);
afterAll(async () => {
  if (f) {
    await pool.query("delete from public.reviews where practitioner_id=$1", [
      f.people.practitioner.id,
    ]);
    await pool.query(
      "delete from private.marketplace_badges where id=any($1::uuid[])",
      [[badge, other].filter(Boolean)],
    );
    await pool.query("delete from public.profiles where id=any($1::uuid[])", [
      extraUsers,
    ]);
    await pool.query("delete from auth.users where id=any($1::uuid[])", [
      extraUsers,
    ]);
    await cleanupRefundFixture(f, {
      resources: [badge, other].filter(Boolean),
    });
  }
  await pool.end();
}, 65000);
it("requires current MFA administrator access for preview and award history", async () => {
  for (const who of ["", "practitioner", "password"]) {
    expect([401, 403]).toContain((await preview({}, who)).status);
    expect([401, 403]).toContain(
      (await call("admin/badge-awards", undefined, who)).status,
    );
  }
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect((await preview()).status).toBe(403);
    expect((await call("admin/badge-awards")).status).toBe(403);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("previews unsaved rules with exact metrics without changing rules, awards or events", async () => {
  const before = await snapshot(),
    r = await preview();
  expect(r.status).toBe(200);
  expect(r.cache).toBe("no-store");
  const p = r.data.items.find(
    (p: any) => p.user_id === f.people.practitioner.id,
  );
  expect(p.outcome).toBe("award");
  expect(p.eligible).toBe(true);
  expect(p.conditions.map((c: any) => c.actual)).toEqual([1, 1, 5]);
  expect(await snapshot()).toEqual(before);
  expect(
    await one(
      pool,
      "select 1 from private.audit where actor_id=$1 and event='badge.rules_previewed' and resource_id=$2",
      [f.people.admin.id, badge],
    ),
  ).toBeTruthy();
});
it("keeps staff awards, predicts automatic removal and honours a staff block", async () => {
  const a = await one(
    pool,
    "insert into private.badge_awards(badge_id,user_id,reason,source) values($1,$2,'Synthetic preview source check','manual') returning id",
    [badge, f.people.practitioner.id],
  );
  try {
    expect((await mine()).outcome).toBe("manual_unchanged");
    await pool.query(
      "update private.badge_awards set source='automatic',rule_revision=0 where id=$1",
      [a!.id],
    );
    expect((await mine()).outcome).toBe("keep");
    expect(
      (await mine({ rules: [{ metric: "completed_bookings", minimum: 2 }] }))
        .outcome,
    ).toBe("remove");
    await pool.query(
      "update private.badge_awards set revoked_at=now(),blocked_by_admin=true where id=$1",
      [a!.id],
    );
    expect((await mine()).outcome).toBe("blocked");
    expect((await mine({ automatic: false })).outcome).toBe("paused");
  } finally {
    await pool.query("delete from private.badge_awards where id=$1", [a!.id]);
  }
});
it("excludes unpublished reviews, unavailable accounts and wrong audiences", async () => {
  await pool.query(
    "update public.reviews set status='pending' where practitioner_id=$1",
    [f.people.practitioner.id],
  );
  try {
    const p = await mine();
    expect(p.outcome).toBe("ineligible");
    expect(p.conditions[1].actual).toBe(0);
    expect(p.conditions[2].actual).toBeNull();
  } finally {
    await pool.query(
      "update public.reviews set status='published' where practitioner_id=$1",
      [f.people.practitioner.id],
    );
  }
  await pool.query(
    "update public.profiles set account_state='closing' where id=$1",
    [f.people.practitioner.id],
  );
  try {
    expect((await mine()).available).toBe(false);
  } finally {
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [f.people.practitioner.id],
    );
  }
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.practitioner.id],
  );
  try {
    expect((await mine()).eligible).toBe(false);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.practitioner.id],
    );
  }
  await pool.query(
    "update public.profiles set is_practitioner=false where id=$1",
    [f.people.practitioner.id],
  );
  try {
    expect((await mine()).matches_audience).toBe(false);
  } finally {
    await pool.query(
      "update public.profiles set is_practitioner=true where id=$1",
      [f.people.practitioner.id],
    );
  }
  await pool.query(
    "update private.marketplace_badges set active=false where id=$1",
    [badge],
  );
  try {
    expect((await mine()).outcome).toBe("paused");
  } finally {
    await pool.query(
      "update private.marketplace_badges set active=true where id=$1",
      [badge],
    );
  }
});
it("rejects stale, cross-audience, malformed and duplicate preview rules", async () => {
  expect((await preview({ revision: 1 })).status).toBe(409);
  for (const overrides of [
    { rules: [] },
    { rules: [rules[0], rules[0]] },
    { rules: [{ metric: "average_rating", minimum: 4.5 }] },
    { rules: [{ metric: "account_days", minimum: 0.5 }] },
    { after: "not-a-uuid" },
    { unknown: true },
  ])
    expect((await preview(overrides)).status).toBe(400);
  expect(
    (
      await call(`admin/badges/${other}/rules/preview`, {
        revision: 0,
        automatic: true,
        rules,
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call(`admin/badges/${randomUUID()}/rules/preview`, {
        revision: 0,
        automatic: true,
        rules,
      })
    ).status,
  ).toBe(404);
});
it("paginates and filters award history beyond the old 100-record limit", async () => {
  await pool.query(
    `insert into private.badge_awards(badge_id,user_id,reason,source,created_at,revoked_at,blocked_by_admin)
 select $1,$2,'Synthetic history '||n,case when n%2=0 then 'automatic' else 'manual' end,'2026-01-01'::timestamptz,'2026-02-01'::timestamptz,n%3=0 from generate_series(1,126) n`,
    [badge, f.people.practitioner.id],
  );
  const ids: string[] = [];
  for (let page = 1; page <= 6; page++) {
    const r = await call(`admin/badge-awards?badge=${badge}&page=${page}`);
    expect(r.status).toBe(200);
    expect(r.cache).toBe("no-store");
    expect(r.data.total).toBe(126);
    expect(r.data.items.length).toBe(page === 6 ? 1 : 25);
    ids.push(...r.data.items.map((a: any) => a.id));
  }
  expect(new Set(ids).size).toBe(126);
  expect(
    (await call(`admin/badge-awards?badge=${badge}&state=active`)).data.total,
  ).toBe(0);
  expect(
    (await call(`admin/badge-awards?badge=${badge}&state=blocked`)).data.total,
  ).toBe(42);
  expect(
    (await call(`admin/badge-awards?badge=${badge}&source=automatic`)).data
      .total,
  ).toBe(63);
  expect((await call(`admin/badge-awards?badge=${other}`)).data.total).toBe(0);
  expect(
    (await call(`admin/badge-awards?badge=${badge}&q=%25`)).data.total,
  ).toBe(0);
  expect(
    (await call(`admin/badge-awards?badge=${badge}&q=Review`)).data.total,
  ).toBe(126);
  expect(
    (
      await call(
        `admin/badge-awards?badge=${badge}&user=${f.people.requester.id}`,
      )
    ).data.total,
  ).toBe(0);
  const past = await call(`admin/badge-awards?badge=${badge}&page=7`);
  expect(past.data.items).toEqual([]);
  expect(past.data.total).toBe(126);
  for (const q of [
    "page=0",
    "page=1.5",
    "page=100001",
    "source=unknown",
    "state=bogus",
    "user=bad",
    "unexpected=yes",
  ])
    expect((await call("admin/badge-awards?" + q)).status).toBe(400);
});
it("shows the staff revocation decision without losing the original award reason", async () => {
  const a = await one(
    pool,
    "insert into private.badge_awards(badge_id,user_id,reason,actor_id) values($1,$2,'Original synthetic award reason',$3) returning id",
    [other, f.people.requester.id, f.people.admin.id],
  );
  const revoked = await call(`admin/badge-awards/${a!.id}/revoke`, {
    reason: "Synthetic review completed successfully",
  });
  expect(revoked.status).toBe(200);
  const history = await call(`admin/badge-awards?badge=${other}`);
  expect(history.status).toBe(200);
  expect(history.data.items[0].reason).toBe("Original synthetic award reason");
  expect(history.data.items[0].revocation.reason).toBe(
    "Synthetic review completed successfully",
  );
  expect(history.data.items[0].revocation.actor_name).toBe(
    f.people.admin.full_name,
  );
});
it("previews every account in bounded pages without overlapping cursor results", async () => {
  const added = await rows(
    pool,
    "insert into auth.users(id,email) select gen_random_uuid(),$1||'-preview-'||n||'@example.test' from generate_series(1,51) n returning id,email",
    [f.tag],
  );
  extraUsers.push(...added.map((x) => x.id));
  for (const p of added)
    await pool.query(
      "insert into public.profiles(id,email,full_name,is_practitioner,created_at) values($1,$2,'Synthetic preview account',true,now()-interval '30 days')",
      [p.id, p.email],
    );
  const total = (await one(
    pool,
    "select count(*)::int total from public.profiles",
  ))!.total;
  const ids: string[] = [];
  let after: string | undefined;
  do {
    const r = await preview({
      rules: [{ metric: "account_days", minimum: 20 }],
      ...(after ? { after } : {}),
    });
    expect(r.status).toBe(200);
    expect(r.data.checked).toBeLessThanOrEqual(50);
    ids.push(...r.data.items.map((p: any) => p.user_id));
    after = r.data.next_cursor;
  } while (after);
  expect(ids).toHaveLength(total);
  expect(new Set(ids).size).toBe(total);
});
