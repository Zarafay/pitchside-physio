import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { authAdmin } from "../apps/api/src/auth.ts";
import { pool, rows, one, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import {
  openAccountSupport,
  changeSupportCase,
  readSupportCase,
} from "../apps/api/src/support-cases.ts";
let f: RefundFixture;
const extras: string[] = [],
  refs: string[] = [];
const tag = `Assignee-${randomUUID()}`;
beforeAll(async () => {
  f = await createRefundFixture();
  for (let n = 0; n < 111; n++) {
    const email = `${tag}-${n}@example.test`;
    const result = await authAdmin.auth.admin.createUser({
      email,
      email_confirm: true,
    });
    if (result.error) throw result.error;
    const id = result.data.user.id;
    extras.push(id);
    await pool.query(
      `insert into public.profiles(id,email,full_name,is_admin,verification_status,created_at) values($1,$2,$3,true,'verified','2020-01-01T00:00:00.123456Z')`,
      [id, email, `${tag} Same name`],
    );
  }
}, 60_000);
afterAll(async () => {
  await pool.query(
    "delete from public.messages where conversation_id=any($1::uuid[])",
    [refs],
  );
  await pool.query(
    "delete from public.conversations where id=any($1::uuid[])",
    [refs],
  );
  if (f) await cleanupRefundFixture(f, { users: extras, resources: refs });
  await pool.end();
}, 60_000);
async function api(path: string, who = "admin") {
  const r = await fetch(`http://127.0.0.1:4100/api/v1${path}`, {
    headers: { Authorization: `Bearer ${f.people[who].token}` },
  });
  return { status: r.status, data: await r.json() };
}
const lookup = (params: Record<string, string> = {}) =>
  api(`/admin/support-assignees?${new URLSearchParams({ q: tag, ...params })}`);
const actor = () => ({ ...f.people.admin, mfa_verified: true });
async function newCase() {
  const c = await transaction((db) =>
    openAccountSupport(
      db,
      f.people.requester,
      "Synthetic search support enquiry",
      randomUUID(),
    ),
  );
  refs.push(c.id);
  return c.case_id;
}
it("visits every one of 111 same-name/time administrators with stable forward and backward cursors", async () => {
  const first = await lookup();
  expect(first.status).toBe(200);
  expect(first.data.total).toBe(111);
  expect(first.data.items).toHaveLength(25);
  const ids = first.data.items.map((a: any) => a.id);
  let current = first.data;
  while (current.next_cursor) {
    const next = await lookup({ after: current.next_cursor });
    expect(next.status).toBe(200);
    current = next.data;
    ids.push(...current.items.map((a: any) => a.id));
  }
  expect(ids).toHaveLength(111);
  expect(new Set(ids).size).toBe(111);
  expect(ids).toEqual([...extras].sort());
  const second = await lookup({ after: first.data.next_cursor });
  const back = await lookup({ before: second.data.previous_cursor });
  expect(back.data.items).toEqual(first.data.items);
  expect(Object.keys(first.data.items[0]).sort()).toEqual(["full_name", "id"]);
});
it("matches wildcard characters literally and permits exact administrator-reference search", async () => {
  const name = `${tag} %_\\ literal`;
  await pool.query("update public.profiles set full_name=$2 where id=$1", [
    extras[0],
    name,
  ]);
  try {
    const r = await lookup({ q: "%_\\" });
    expect(r.data.items).toEqual([{ id: extras[0], full_name: name }]);
    expect((await lookup({ q: extras[0] })).data.items[0].id).toBe(extras[0]);
  } finally {
    await pool.query("update public.profiles set full_name=$2 where id=$1", [
      extras[0],
      `${tag} Same name`,
    ]);
  }
});
it("requires current MFA admin access and rejects cross-query/queue cursors and malformed input", async () => {
  const first = await lookup();
  for (const who of ["requester", "practitioner", "password"])
    expect((await api("/admin/support-assignees", who)).status).toBe(403);
  expect(
    (await lookup({ q: "different", after: first.data.next_cursor })).status,
  ).toBe(400);
  expect(
    (await api(`/support-cases?after=${first.data.next_cursor}`)).status,
  ).toBe(400);
  for (const params of [
    { after: "not-valid" },
    { after: first.data.next_cursor, before: first.data.next_cursor },
    { q: "x".repeat(161) },
    { filter: "invalid" },
  ] as Record<string, string>[])
    expect((await lookup(params)).status).toBe(400);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect((await lookup()).status).toBe(403);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("excludes suspended and inactive admins and tells an exhausted stale cursor to reset", async () => {
  const first = await lookup();
  let current = first.data;
  while (current.next_cursor)
    current = (await lookup({ after: current.next_cursor })).data;
  const last = current.items.map((a: any) => a.id);
  const previous = await lookup({ before: current.previous_cursor });
  await pool.query(
    "update public.profiles set is_admin=false where id=any($1::uuid[])",
    [last],
  );
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [previous.data.items[0].id],
  );
  try {
    const stale = await lookup({ after: previous.data.next_cursor });
    expect(stale.data.reset_required).toBe(true);
    expect(stale.data.items).toEqual([]);
    expect((await lookup()).data.total).toBe(99);
  } finally {
    await pool.query(
      "update public.profiles set is_admin=true,verification_status='verified' where id=any($1::uuid[])",
      [extras],
    );
  }
});
it("keeps current owner identity independent of directory page and never exposes it to the requester", async () => {
  const id = await newCase(),
    target = [...extras].sort().at(-1)!;
  await transaction((db) =>
    changeSupportCase(db, id, actor(), {
      action: "assign",
      expected_version: 1,
      assigned_to: target,
      reason: "Synthetic scale assignment check",
    }),
  );
  expect((await lookup()).data.items.some((a: any) => a.id === target)).toBe(
    false,
  );
  expect((await api(`/support-cases/${id}`)).data.assignee).toMatchObject({
    id: target,
    available: true,
  });
  expect(
    (await api(`/support-cases/${id}`, "requester")).data,
  ).not.toHaveProperty("assignee");
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    target,
  ]);
  try {
    expect(await readSupportCase(pool, id, actor())).toMatchObject({
      assignee: {
        id: target,
        available: false,
      },
    });
    await expect(
      transaction((db) =>
        changeSupportCase(db, id, actor(), {
          action: "assign",
          expected_version: 2,
          assigned_to: target,
          reason: "Must recheck current assignee role",
        }),
      ),
    ).rejects.toThrow();
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      target,
    ]);
  }
});
it("combines reference search with every case status filter without crossing requester boundaries", async () => {
  const cases: Record<string, string> = {};
  for (const status of [
    "open",
    "in_progress",
    "waiting_on_requester",
    "resolved",
  ]) {
    const id = await newCase();
    cases[status] = id;
    await pool.query("update private.support_cases set status=$2 where id=$1", [
      id,
      status,
    ]);
  }
  for (const [filter, status] of [
    ["received", "open"],
    ["in_progress", "in_progress"],
    ["waiting_on_requester", "waiting_on_requester"],
    ["resolved", "resolved"],
  ]) {
    const params = new URLSearchParams({ q: cases[status], filter });
    for (const who of ["admin", "requester"]) {
      const r = await api(`/support-cases?${params}`, who);
      expect(r.status).toBe(200);
      expect(r.data.items.map((c: any) => c.id)).toEqual([cases[status]]);
    }
    expect(
      (await api(`/support-cases?${params}`, "practitioner")).data.total,
    ).toBe(0);
  }
  expect(
    (await api(`/support-cases?q=${cases.resolved}&filter=open`)).data.total,
  ).toBe(0);
  expect(
    (await api(`/support-cases?q=${cases.open}&filter=open`)).data.total,
  ).toBe(1);
  expect((await api("/support-cases?q=%25")).data.total).toBe(0);
  expect((await api("/support-cases?filter=bogus")).status).toBe(400);
});
