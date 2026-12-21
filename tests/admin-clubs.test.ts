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
let f: RefundFixture,
  club: string,
  other: string,
  booking: string,
  hidden: string,
  job: string;
const extraUsers: string[] = [];
async function get(query = "", who = "admin", id = club) {
  const r = await fetch(
    `http://127.0.0.1:4100/api/v1/admin/clubs/${id}?${query}`,
    { headers: who ? { Authorization: `Bearer ${f.people[who].token}` } : {} },
  );
  return {
    status: r.status,
    data: await r.json(),
    cache: r.headers.get("cache-control"),
  };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 120, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  for (const key of ["club", "other"]) {
    const o = await one(
      pool,
      "insert into public.organisations(name,county) values($1,'Dublin') returning id",
      [`Club workspace ${key} ${f.tag}`],
    );
    if (key === "club") club = o!.id;
    else other = o!.id;
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner')",
      [o!.id, f.people.requester.id],
    );
  }
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'manager'),($1,$3,'finance')",
    [club, f.people.practitioner.id, f.people.admin.id],
  );
  for (const kind of ["visible", "hidden", "other"]) {
    const { b, j } = await paidRefundBooking(f);
    await pool.query("update public.jobs set organisation_id=$2 where id=$1", [
      j.id,
      kind === "other" ? other : club,
    ]);
    if (kind === "visible") {
      booking = b.id;
      job = j.id;
    }
    if (kind === "hidden") {
      hidden = b.id;
      await pool.query(
        "update public.bookings set identity_revealed_at=null,payment_status='pending',status='awaiting_payment' where id=$1",
        [b.id],
      );
    }
  }
  await pool.query(
    "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'dispute','Private evidence never part of a club overview')",
    [booking, f.people.requester.id],
  );
  for (const state of ["pending", "expired", "accepted"])
    await pool.query(
      `insert into public.organisation_invites(organisation_id,invitee_email,inviter_id,role,status,expires_at) values($1,$2,$3,'finance',$4,now()+interval '10 days')`,
      [
        club,
        `club-${state}-${f.tag}@example.test`,
        f.people.requester.id,
        state,
      ],
    );
}, 65000);
afterAll(async () => {
  if (extraUsers.length) {
    await pool.query("delete from public.profiles where id=any($1::uuid[])", [
      extraUsers,
    ]);
    await pool.query("delete from auth.users where id=any($1::uuid[])", [
      extraUsers,
    ]);
  }
  if (f)
    await pool.query(
      "delete from public.organisation_invites where organisation_id=any($1::uuid[])",
      [[club, other].filter(Boolean)],
    );
  if (f)
    await cleanupRefundFixture(f, {
      organisations: [club, other].filter(Boolean),
    });
  await pool.end();
}, 65000);
it("requires current MFA administration even for club owners and managers", async () => {
  for (const who of ["", "requester", "practitioner", "password"])
    expect((await get("", who)).status).toBe(who ? 403 : 401);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect((await get()).status).toBe(403);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("shows scoped club counts, member roles and metadata-only access audits", async () => {
  const r = await get();
  expect(r.status).toBe(200);
  expect(r.cache).toBe("no-store");
  expect(r.data.club.id).toBe(club);
  expect(r.data.counts).toMatchObject({
    members: 3,
    available_owners: 1,
    jobs: 2,
    bookings: 2,
    upcoming_bookings: 1,
    open_cases: 1,
    pending_invitations: 1,
  });
  expect(r.data.items.map((x: any) => x.role).sort()).toEqual([
    "finance",
    "manager",
    "owner",
  ]);
  expect(r.data.items.every((x: any) => !("token" in x) && !("bio" in x))).toBe(
    true,
  );
  const a = await one(
    pool,
    "select detail from private.audit where actor_id=$1 and event='admin.club_viewed' and resource_id=$2 order by created_at desc limit 1",
    [f.people.admin.id, club],
  );
  expect(a!.detail).toMatchObject({ view: "members", page: 1 });
  expect(JSON.stringify(a!.detail)).not.toContain(f.people.requester.email);
});
it("reflects unavailable owners and current role filters without granting club actions", async () => {
  const owner = await get("role=owner");
  expect(owner.data.total).toBe(1);
  expect(owner.data.items[0].id).toBe(f.people.requester.id);
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.requester.id],
  );
  try {
    const r = await get("state=unavailable");
    expect(r.status).toBe(200);
    expect(r.data.total).toBe(1);
    expect(r.data.counts.available_owners).toBe(0);
    expect(r.data.items[0].available).toBe(false);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
  expect((await get("q=%25")).data.total).toBe(0);
});
it("keeps booking and request records inside their club and preserves unpaid anonymity", async () => {
  const r = await get("view=bookings");
  expect(r.status).toBe(200);
  expect(r.data.total).toBe(2);
  const visible = r.data.items.find((x: any) => x.id === booking),
    secret = r.data.items.find((x: any) => x.id === hidden);
  expect(visible.practitioner_name).toBe(f.people.practitioner.full_name);
  expect(visible.currency).toBe("EUR");
  expect(visible.open_cases).toBe(1);
  expect(secret.practitioner_name).toBeNull();
  expect(secret).not.toHaveProperty("practitioner_id");
  expect(JSON.stringify(r.data)).not.toContain("Private evidence");
  expect(JSON.stringify(r.data)).not.toContain("provider_object_id");
  expect((await get("view=bookings&state=awaiting_payment")).data.total).toBe(
    1,
  );
  const jobs = await get("view=jobs");
  expect(jobs.status).toBe(200);
  expect(jobs.data.total).toBe(2);
  expect(jobs.data.items.map((x: any) => x.id)).toContain(job);
  expect(jobs.data.items[0]).not.toHaveProperty("contact_phone");
  expect((await get("view=bookings", "admin", other)).data.total).toBe(1);
});
it("lists invitation decisions with a minimal projection and correct status filters", async () => {
  const r = await get("view=invitations");
  expect(r.status).toBe(200);
  expect(r.data.total).toBe(3);
  expect(Object.keys(r.data.items[0]).sort()).toEqual(
    [
      "id",
      "invitee_email",
      "role",
      "status",
      "expires_at",
      "responded_at",
      "invited_by",
    ].sort(),
  );
  expect((await get("view=invitations&state=expired")).data.total).toBe(1);
  expect((await get("view=invitations&state=pending")).data.total).toBe(1);
  expect((await get("view=invitations&q=club-accepted")).data.total).toBe(1);
});
it("uses current time for pending invitations and upcoming bookings", async () => {
  const original = await one(
    pool,
    "select starts_at,ends_at from public.bookings where id=$1",
    [booking],
  );
  await pool.query(
    "update public.bookings set starts_at=now()-interval '1 hour',ends_at=now()+interval '1 hour' where id=$1",
    [booking],
  );
  try {
    expect((await get()).data.counts.upcoming_bookings).toBe(0);
  } finally {
    await pool.query(
      "update public.bookings set starts_at=$2,ends_at=$3 where id=$1",
      [booking, original!.starts_at, original!.ends_at],
    );
  }
  const invite = await one(
    pool,
    "insert into public.organisation_invites(organisation_id,invitee_email,inviter_id,role,status,expires_at) values($1,$2,$3,'manager','pending',now()-interval '1 minute') returning id",
    [club, `clock-${f.tag}@example.test`, f.people.requester.id],
  );
  try {
    const r = await get("view=invitations&state=expired");
    expect(r.status).toBe(200);
    expect(r.data.items.find((x: any) => x.id === invite!.id)?.status).toBe(
      "expired",
    );
    expect(r.data.counts.pending_invitations).toBe(1);
  } finally {
    await pool.query("delete from public.organisation_invites where id=$1", [
      invite!.id,
    ]);
  }
});
it("rejects malformed IDs, wrong-view filters and nonexistent clubs", async () => {
  expect((await get("", "admin", randomUUID())).status).toBe(404);
  expect((await get("", "admin", "bad")).status).toBe(400);
  for (const query of [
    "view=unknown",
    "page=0",
    "page=1.5",
    "page=10001",
    "state=bogus",
    "view=jobs&role=owner",
    "view=bookings&state=expired",
    "unexpected=value",
    "q=" + "x".repeat(121),
  ])
    expect((await get(query)).status, query).toBe(400);
});
it("paginates members, requests, bookings and invitations independently beyond25 records", async () => {
  const people = await rows(
    pool,
    "insert into auth.users(id,email) select gen_random_uuid(),$1||'-club-page-'||n||'@example.test' from generate_series(1,26) n returning id,email",
    [f.tag],
  );
  extraUsers.push(...people.map((x) => x.id));
  for (const p of people) {
    await pool.query(
      "insert into public.profiles(id,email,full_name) values($1,$2,'Synthetic club page member')",
      [p.id, p.email],
    );
    await pool.query("insert into public.memberships values($1,$2,'manager')", [
      club,
      p.id,
    ]);
  }
  for (let n = 0; n < 26; n++) {
    const { b, j } = await paidRefundBooking(f);
    await pool.query(
      "update public.jobs set organisation_id=$2,title=$3 where id=$1",
      [j.id, club, "Paged club request " + n],
    );
    await pool.query(
      "insert into public.organisation_invites(organisation_id,invitee_email,inviter_id,role,status) values($1,$2,$3,'manager','declined')",
      [club, `page-${n}-${f.tag}@example.test`, f.people.requester.id],
    );
  }
  for (const [view, total] of [
    ["members", 29],
    ["jobs", 28],
    ["bookings", 28],
    ["invitations", 29],
  ] as const) {
    const first = await get(`view=${view}`),
      second = await get(`view=${view}&page=2`);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.data.total).toBe(total);
    expect(first.data.items).toHaveLength(25);
    expect(second.data.items).toHaveLength(total - 25);
    expect(
      new Set([...first.data.items, ...second.data.items].map((x: any) => x.id))
        .size,
    ).toBe(total);
    const empty = await get(`view=${view}&page=3`);
    expect(empty.data.total).toBe(total);
    expect(empty.data.items).toEqual([]);
  }
  const filtered = await get("view=jobs&q=Paged%20club%20request");
  expect(filtered.data.total).toBe(26);
});
