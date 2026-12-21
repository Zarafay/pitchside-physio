import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
let f: RefundFixture;
const operation = randomUUID(),
  incomplete = randomUUID();
const reason = "Synthetic history recovery verification";
async function get(suffix = "", who = "admin") {
  const r = await fetch(
    "http://127.0.0.1:4100/api/v1/admin/users/bulk-history" + suffix,
    {
      headers: who ? { Authorization: `Bearer ${f.people[who].token}` } : {},
    },
  );
  return {
    status: r.status,
    data: await r.json(),
    cache: r.headers.get("cache-control"),
  };
}
const detail = () => `/${f.people.admin.id}/${operation}`;
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 75, auth: 4, mfa: 3 });
  f = await createRefundFixture();
}, 65000);
afterAll(async () => {
  if (f) await cleanupRefundFixture(f);
  await pool.end();
}, 30000);
it("requires MFA administrator access for both history and individual records", async () => {
  for (const who of ["", "practitioner", "password"])
    for (const path of ["", detail()])
      expect((await get(path, who)).status).toBe(who ? 403 : 401);
  for (const query of [
    "?scope=other",
    "?action=grant_admin",
    "?page=0",
    "?page=1.5",
    "?page=10001",
    "?unknown=true",
  ])
    expect((await get(query)).status).toBe(400);
  expect((await get("/invalid/invalid")).status).toBe(400);
});
it("recovers the committed result after a lost response without replaying mutations", async () => {
  const body = {
    operation_id: operation,
    action: "flag",
    user_ids: [f.people.practitioner.id, randomUUID()],
    severity: "medium",
    reason,
  };
  const post = () =>
    fetch("http://127.0.0.1:4100/api/v1/admin/users/bulk", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${f.people.admin.token}`,
      },
      body: JSON.stringify(body),
    });
  const response = await post();
  expect(response.status).toBe(200);
  // Deliberately discard the successful response; retrieve its saved record.
  const r = await get(detail());
  expect(r.status).toBe(200);
  expect(r.cache).toBe("no-store");
  expect(r.data).toMatchObject({
    operation_id: operation,
    actor_id: f.people.admin.id,
    action: "flag",
    reason,
    changed: 1,
    skipped: 1,
  });
  expect(
    r.data.results.find((x: any) => x.user_id === f.people.practitioner.id),
  ).toMatchObject({
    outcome: "flagged",
    account_state: "active",
    verification_status: "verified",
  });
  expect(
    r.data.results.find((x: any) => x.outcome === "account_missing")
      .account_name,
  ).toBeNull();
  expect(JSON.stringify(r.data)).not.toContain("request_hash");
  expect(r.data.results.every((x: any) => !Object.hasOwn(x, "id"))).toBe(true);
  expect((await (await post()).json()).actor_id).toBe(f.people.admin.id);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.moderation_flags where actor_id=$1",
        [f.people.admin.id],
      )
    ).n,
  ).toBe(1);
  await pool.query(
    "update public.profiles set verification_status='pending' where id=$1",
    [f.people.practitioner.id],
  );
  const fresh = await get(detail());
  expect(
    fresh.data.results.find((x: any) => x.outcome === "flagged")
      .verification_status,
  ).toBe("pending");
  expect(fresh.data.changed).toBe(1);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.audit where actor_id=$1 and event='staff.protected_read' and detail->>'scope'='admin_bulk_history'",
        [f.people.admin.id],
      )
    ).n,
  ).toBeGreaterThanOrEqual(2);
});
it("paginates completed receipts, filters ownership/actions and uses composite identity", async () => {
  for (let i = 0; i < 26; i++) {
    await pool.query(
      "insert into private.admin_bulk_actions(actor_id,id,request_hash,result) values($1,$2,$3,$4)",
      [
        f.people.admin.id,
        randomUUID(),
        "a".repeat(64),
        { action: "restore", changed: 0, skipped: 0, results: [] },
      ],
    );
  }
  await pool.query(
    "insert into private.admin_bulk_actions(actor_id,id,request_hash,result) values($1,$2,$3,$4),($5,$6,$3,null)",
    [
      f.people.requester.id,
      operation,
      "b".repeat(64),
      { action: "suspend", changed: 0, skipped: 0, results: [] },
      f.people.admin.id,
      incomplete,
    ],
  );
  const first = await get("?scope=mine&action=restore");
  expect(first.data).toMatchObject({ total: 26, page: 1, page_size: 25 });
  expect(first.data.items).toHaveLength(25);
  expect(
    first.data.items.every(
      (x: any) =>
        x.actor_id === f.people.admin.id &&
        !Object.hasOwn(x, "reason") &&
        !Object.hasOwn(x, "results"),
    ),
  ).toBe(true);
  const last = await get("?scope=mine&action=restore&page=999");
  expect(last.data.page).toBe(2);
  expect(last.data.items).toHaveLength(1);
  expect(
    new Set(
      [...first.data.items, ...last.data.items].map((x) => x.operation_id),
    ).size,
  ).toBe(26);
  expect((await get("?scope=mine&action=suspend")).data.total).toBe(0);
  const other = await get(`/${f.people.requester.id}/${operation}`);
  expect(other.data.action).toBe("suspend");
  expect(other.data.reason).toBeNull();
  expect((await get(`/${f.people.admin.id}/${incomplete}`)).status).toBe(404);
  expect((await get(`/${randomUUID()}/${operation}`)).status).toBe(404);
  expect((await get("?scope=mine")).data.total).toBe(27);
});
