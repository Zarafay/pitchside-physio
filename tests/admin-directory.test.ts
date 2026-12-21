import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { directoryCSV } from "../apps/api/src/admin-directory.ts";
let f: RefundFixture, organisation: string;
const paginationUsers: string[] = [];
async function call(path: string, who = "admin") {
  const response = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    headers: who ? { Authorization: `Bearer ${f.people[who].token}` } : {},
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    data: response.headers.get("content-type")?.includes("json")
      ? JSON.parse(text)
      : null,
  };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 80, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set full_name=$2,county='Cork',created_at='2026-07-01T23:30:00Z',bio='Synthetic profile biography',sports=array['Rugby'],experience_years=3 where id=$1",
    [f.people.practitioner.id, '=Synthetic, "CSV" ' + f.tag],
  );
  const o = await one(
    pool,
    "insert into public.organisations(name,county) values($1,'Cork') returning id",
    ["Directory QA " + f.tag],
  );
  organisation = o.id;
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner')",
    [organisation, f.people.practitioner.id],
  );
  await paidRefundBooking(f);
}, 65000);
afterAll(async () => {
  if (paginationUsers.length) {
    await pool.query("delete from public.profiles where id=any($1::uuid[])", [
      paginationUsers,
    ]);
    await pool.query("delete from auth.users where id=any($1::uuid[])", [
      paginationUsers,
    ]);
  }
  if (f)
    await cleanupRefundFixture(f, {
      organisations: organisation ? [organisation] : [],
    });
  await pool.end();
}, 30000);
it("requires MFA admin for export and account overview, without leaking records", async () => {
  for (const who of ["", "practitioner", "password"])
    for (const path of [
      "admin/directory/export",
      `admin/users/${f.people.practitioner.id}/summary`,
    ]) {
      const response = await call(path, who);
      expect(response.status).toBe(who ? 403 : 401);
      expect(response.text).not.toContain(f.people.practitioner.email);
    }
});
it("applies county, role, verification, state and Dublin joined-date filters consistently", async () => {
  const q = new URLSearchParams({
    q: f.tag,
    kind: "practitioner",
    county: "Cork",
    status: "verified",
    state: "active",
    from: "2026-07-02",
    to: "2026-07-02",
  });
  const result = await call("admin/directory?" + q);
  expect(result.status).toBe(200);
  expect(result.data.total).toBe(1);
  expect(result.data.items[0].id).toBe(f.people.practitioner.id);
  q.set("to", "2026-07-01");
  expect((await call("admin/directory?" + q)).status).toBe(400);
  q.set("from", "2026-07-01");
  expect((await call("admin/directory?" + q)).data.total).toBe(0);
  q.set("from", "2026-07-02");
  q.set("to", "2026-07-02");
  q.set("status", "pending");
  expect((await call("admin/directory?" + q)).data.total).toBe(0);
  for (const query of [
    "status=nonsense",
    "state=nonsense",
    "from=2026-02-30",
    "page=0",
  ])
    expect((await call("admin/directory?" + query)).status).toBe(400);
});
it("exports filtered records across pages, escapes spreadsheet formulas and audits the download", async () => {
  const response = await call(
    "admin/directory/export?" +
      new URLSearchParams({
        q: f.tag,
        kind: "practitioner",
        county: "Cork",
        page: "999",
      }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/csv");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-disposition")).toContain(
    "pitchside-accounts.csv",
  );
  expect(response.text).toContain('"\'=Synthetic, ""CSV""');
  expect(response.text).toContain(f.people.practitioner.email);
  expect(response.text).not.toContain(f.people.requester.email);
  expect(response.text).not.toContain("Synthetic profile biography");
  const receipt = await one(
    pool,
    "select id from private.audit where actor_id=$1 and event='staff.protected_read' and detail->>'scope'='admin_directory_export'",
    [f.people.admin.id],
  );
  expect(receipt).toBeTruthy();
  const cells = directoryCSV([
    {
      name: "\t=1",
      email: "+SUM(1)",
      county: "@foo",
      profession: "-1",
      status: "normal\ntext",
    },
  ]);
  expect(cells).toContain('"\'\t=1"');
  expect(cells).toContain('"\'+SUM(1)"');
  expect(cells).toContain('"\'@foo"');
  expect(cells).toContain('"\'-1"');
  expect(cells).toContain('"normal\ntext"');
});
it("keeps users and clubs distinct and treats search wildcard characters literally", async () => {
  const users = await call(
    "admin/directory?" + new URLSearchParams({ q: f.tag, kind: "user" }),
  );
  expect(users.data.total).toBe(3);
  expect(users.data.items.every((r: any) => r.kind !== "organisation")).toBe(
    true,
  );
  const clubs = await call(
    "admin/directory/export?" +
      new URLSearchParams({ q: f.tag, kind: "organisation" }),
  );
  expect(clubs.text).toContain("Directory QA " + f.tag);
  expect(clubs.text).not.toContain(f.people.practitioner.email);
  expect(
    (await call("admin/directory?" + new URLSearchParams({ q: "%" + f.tag })))
      .data.total,
  ).toBe(0);
  expect(
    (
      await call(
        "admin/directory?" +
          new URLSearchParams({
            q: f.tag,
            kind: "practitioner",
            account: f.people.requester.id,
          }),
      )
    ).data.total,
  ).toBe(0);
});
it("returns an account workspace summary with real counts and no credential contents or secrets", async () => {
  const result = await call(`admin/users/${f.people.practitioner.id}/summary`);
  expect(result.status).toBe(200);
  expect(result.data.profile.bio).toBe("Synthetic profile biography");
  expect(result.data.counts.bookings).toBe(1);
  expect(result.data.counts.completed).toBe(0);
  expect(result.data.rating.review_count).toBe(0);
  expect(result.data.organisations).toEqual([
    { id: organisation, name: "Directory QA " + f.tag, role: "owner" },
  ]);
  expect(result.data.badges).toEqual([]);
  expect(result.data.profile).not.toHaveProperty("notifications");
  expect(result.data.profile).not.toHaveProperty("minimum_fee");
  expect(result.text).not.toContain("access_token");
  expect(
    (await call("admin/users/00000000-0000-4000-8000-000000000000/summary"))
      .status,
  ).toBe(404);
  expect((await call("admin/users/invalid/summary")).status).toBe(400);
  expect(
    await one(
      pool,
      "select id from private.audit where actor_id=$1 and resource_id=$2 and detail->>'scope'='admin_account_summary'",
      [f.people.admin.id, f.people.practitioner.id],
    ),
  ).toBeTruthy();
});

it("exports all matching accounts beyond the 25-row directory page", async () => {
  const added = await pool.query(
    "insert into auth.users(id,email) select gen_random_uuid(),$1||'-directory-'||n||'@example.test' from generate_series(1,27) n returning id,email",
    [f.tag],
  );
  paginationUsers.push(...added.rows.map((r) => r.id));
  for (const user of added.rows)
    await pool.query(
      "insert into public.profiles(id,email,full_name) values($1,$2,'Synthetic CSV page record')",
      [user.id, user.email],
    );
  const query = new URLSearchParams({ q: f.tag, kind: "user" });
  const first = await call("admin/directory?" + query);
  expect(first.data.total).toBe(30);
  expect(first.data.items.length).toBe(25);
  query.set("page", "2");
  const second = await call("admin/directory?" + query);
  expect(second.data.items.length).toBe(5);
  const exported = await call("admin/directory/export?" + query);
  expect(exported.status).toBe(200);
  for (const item of [...first.data.items, ...second.data.items])
    expect(exported.text).toContain(item.email);
  expect(exported.text.trim().split("\r\n").length).toBe(31);
});
