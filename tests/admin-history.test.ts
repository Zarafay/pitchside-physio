import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, rows } from "../apps/api/src/db.ts";
import { readAdminHistorySnapshot } from "../apps/api/src/admin-history.ts";
import { adminHistorySections } from "@pitchside/contracts/admin-history";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import {
  createHistoryFixture,
  cleanupHistoryFixture,
  type HistoryFixture,
} from "./helpers/admin-history-fixture.ts";

let fixture: HistoryFixture;
async function call(
  account: string,
  query: Record<string, string> = {},
  who = "admin",
) {
  const response = await fetch(
    `http://127.0.0.1:4100/api/v1/admin/users/${account}/history?${new URLSearchParams(query)}`,
    {
      headers: { Authorization: `Bearer ${fixture.people[who]?.token || ""}` },
    },
  );
  return { status: response.status, data: await response.json() };
}
async function page(
  section: string,
  query: Record<string, string> = {},
  account = fixture.people.subject.id,
) {
  const r = await call(account, { section, ...query });
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  return r.data;
}
beforeAll(() => waitForSharedIPBudget({ api: 180, auth: 6, mfa: 4 }), 65000);
beforeAll(async () => {
  fixture = await createHistoryFixture();
}, 30000);
afterAll(async () => {
  if (fixture) await cleanupHistoryFixture(fixture);
  await pool.end();
}, 30000);

describe("Complete administrator account history", () => {
  it("checks administrator MFA before disclosing accounts or parsing section queries", async () => {
    for (const section of adminHistorySections)
      for (const who of ["", "subject", "other", "password"])
        expect(
          (await call(fixture.people.subject.id, { section }, who)).status,
        ).toBe(who ? 403 : 401);
    expect(
      (await call("invalid", { section: "invalid" }, "subject")).status,
    ).toBe(403);
    expect((await call("invalid")).status).toBe(400);
    expect((await call(randomUUID())).status).toBe(404);
  });
  it("walks all three sections past 25 and 50 with exact microsecond ordering and reverse navigation", async () => {
    for (const section of adminHistorySections) {
      const first = await page(section);
      expect(first.items).toHaveLength(25);
      expect(first.total).toBe(53);
      expect(first.counts).toEqual({ jobs: 53, bookings: 53, credentials: 53 });
      expect(first.organisations).toEqual([
        { id: fixture.org, name: fixture.tag, role: "finance" },
      ]);
      const second = await page(section, { after: first.next_cursor });
      const back = await page(section, { before: second.previous_cursor });
      expect(back.items.map((x: any) => x.id)).toEqual(
        first.items.map((x: any) => x.id),
      );
      const third = await page(section, { after: second.next_cursor });
      expect(third.items).toHaveLength(3);
      expect(third.next_cursor).toBeNull();
      const seen = [...first.items, ...second.items, ...third.items].map(
        (x: any) => x.id,
      );
      const expected = await rows(
        pool,
        section === "bookings"
          ? "select id from public.bookings where requester_id=$1 or practitioner_id=$1 or payer_id=$1 order by created_at desc,id desc"
          : `select id from public.${section} where ${section === "jobs" ? "owner_id" : "user_id"}=$1 order by created_at desc,id desc`,
        [fixture.people.subject.id],
      );
      expect(seen).toEqual(expected.map((x) => x.id));
      expect(new Set(seen).size).toBe(53);
    }
  });
  it("filters booking participation without duplicating overlapping requester and payer roles", async () => {
    expect((await page("bookings", { filter: "requester" })).total).toBe(53);
    const payer = await page("bookings", { filter: "payer" });
    expect(payer.total).toBe(27);
    expect(
      payer.items.every(
        (b: any) => b.is_requester && b.is_payer && !b.is_practitioner,
      ),
    ).toBe(true);
    expect((await page("bookings", { filter: "practitioner" })).total).toBe(0);
    const other = await page(
      "bookings",
      { filter: "practitioner" },
      fixture.people.other.id,
    );
    expect(other.total).toBe(53);
    expect(
      other.items.every((b: any) => b.is_practitioner && !b.is_requester),
    ).toBe(true);
    expect(
      (await page("bookings", { filter: "payer" }, fixture.people.other.id))
        .total,
    ).toBe(26);
  });
  it("binds cursors to account, section, filter and literal search and rejects invalid query input", async () => {
    const p = await page("jobs");
    const invalidQueries: Record<string, string>[] = [
      { section: "bookings", after: p.next_cursor },
      { section: "jobs", filter: "closed", after: p.next_cursor },
      { section: "jobs", q: fixture.tag, after: p.next_cursor },
      { section: "jobs", after: p.next_cursor, before: p.next_cursor },
      { section: "jobs", after: "bad" },
      { section: "unknown" },
      { section: "jobs", filter: "requester" },
      { section: "jobs", limit: "1000" },
    ];
    for (const query of invalidQueries)
      expect((await call(fixture.people.subject.id, query)).status).toBe(400);
    expect(
      (
        await call(fixture.people.other.id, {
          section: "jobs",
          after: p.next_cursor,
        })
      ).status,
    ).toBe(400);
    expect((await page("jobs", { q: "%_" })).total).toBe(1);
    expect((await page("jobs", { q: "' OR true --" })).total).toBe(0);
    expect((await page("jobs", { filter: "closed" })).total).toBe(53);
    expect((await page("jobs", { filter: "active" })).total).toBe(0);
  });
  it("omits private evidence fields, isolates account records and keeps suspended-account history reviewable", async () => {
    const credentials = await page("credentials");
    expect(JSON.stringify(credentials)).not.toMatch(
      /PRIVATE_HISTORY|FOREIGN_EVIDENCE/,
    );
    expect(
      credentials.items.every(
        (c: any) =>
          c.id &&
          c.created_at &&
          !("storage_path" in c) &&
          !("review_note" in c),
      ),
    ).toBe(true);
    expect((await page("credentials", { filter: "approved" })).total).toBe(14);
    expect((await page("jobs", {}, fixture.people.other.id)).total).toBe(0);
    expect((await page("credentials", {}, fixture.people.other.id)).total).toBe(
      1,
    );
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [fixture.people.subject.id],
    );
    try {
      expect((await page("jobs")).total).toBe(53);
      expect(
        (await call(fixture.people.subject.id, {}, "subject")).status,
      ).toBe(403);
    } finally {
      await pool.query(
        "update public.profiles set verification_status='verified' where id=$1",
        [fixture.people.subject.id],
      );
    }
  });
  it("keeps page boundaries stable after removed evidence and newly arriving records", async () => {
    const first = await page("credentials");
    const second = await page("credentials", { after: first.next_cursor });
    await pool.query(
      "delete from public.credentials where id=any($1::uuid[])",
      [[first.items[0].id, first.items.at(-1).id]],
    );
    await pool.query(
      "insert into public.credentials(user_id,kind,label) values($1,'qualification',$2)",
      [fixture.people.subject.id, fixture.tag + " NEW_EVIDENCE"],
    );
    const again = await page("credentials", { after: first.next_cursor });
    expect(again.items.map((x: any) => x.id)).toEqual(
      second.items.map((x: any) => x.id),
    );
    expect(again.total).toBe(52);
    expect((await page("credentials")).items[0].label).toContain(
      "NEW_EVIDENCE",
    );
  });
  it("signals empty-page recovery and returns current membership after changes", async () => {
    let p = await page("credentials"),
      cursor = "";
    while (p.next_cursor) {
      cursor = p.next_cursor;
      p = await page("credentials", { after: cursor });
    }
    await pool.query(
      "delete from public.credentials where id=any($1::uuid[])",
      [p.items.map((x: any) => x.id)],
    );
    await pool.query(
      "delete from public.memberships where organisation_id=$1 and user_id=$2",
      [fixture.org, fixture.people.subject.id],
    );
    const empty = await page("credentials", { after: cursor });
    expect(empty.items).toEqual([]);
    expect(empty.reset_required).toBe(true);
    expect(empty.total).toBe(50);
    expect(empty.organisations).toEqual([]);
  });
  it("uses the Irish expiry date before scheduling while keeping today's and undated approvals current", async () => {
    // Uncommitted fixture rows isolate the before-scheduler state from the
    // retained background worker. Exercise the same SQL composition as HTTP.
    const db = await pool.connect();
    await db.query("begin");
    try {
      const marker = fixture.tag + " Irish expiry boundary";
      await db.query(
        `insert into public.credentials(user_id,kind,label,status,expires_at,storage_path)
      select $1,'qualification',$2||' '||name,'approved',
      case when days is null then null else (now() at time zone 'Europe/Dublin')::date+days end,
      'PRIVATE_HISTORY_EXPIRY_CHECK'
      from (values('yesterday',-1),('today',0),('undated',null::int)) as bounds(name,days)`,
        [fixture.people.subject.id, marker],
      );
      const expired = await readAdminHistorySnapshot(
        db,
        fixture.people.subject.id,
        { section: "credentials", q: marker, filter: "expired" },
      );
      expect(expired.total).toBe(1);
      expect(expired.items[0]).toMatchObject({
        status: "expired",
        review_status: "approved",
        label: marker + " yesterday",
      });
      const approved = await readAdminHistorySnapshot(
        db,
        fixture.people.subject.id,
        {
          section: "credentials",
          q: marker,
          filter: "approved",
        },
      );
      expect(approved.total).toBe(2);
      expect(approved.items.map((c: any) => c.label).sort()).toEqual([
        marker + " today",
        marker + " undated",
      ]);
      const stored = await rows(
        db,
        "select status from public.credentials where user_id=$1 and label like $2",
        [fixture.people.subject.id, marker + "%"],
      );
      expect(stored.map((c) => c.status)).toEqual([
        "approved",
        "approved",
        "approved",
      ]);
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
});
