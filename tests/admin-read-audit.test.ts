import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
let f: RefundFixture;
const thread = randomUUID(),
  marker = "Private read query " + randomUUID();
let reportId = "";
const constraint = "qa_admin_read_" + randomUUID().replaceAll("-", "");
async function api(
  path: string,
  who = "admin",
  method = "GET",
  body?: unknown,
) {
  const response = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(f.people[who]?.token
        ? { Authorization: "Bearer " + f.people[who].token }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: response.status,
    data: await response.json(),
    cache: response.headers.get("cache-control"),
  };
}
async function receipts() {
  return rows(
    pool,
    "select resource_id,detail from private.audit where actor_id=$1 and event='staff.protected_read' order by created_at,id",
    [f.people.admin.id],
  );
}
function paths() {
  return [
    ["/admin", "admin_queue_counts", null],
    [
      "/admin/directory?q=" + encodeURIComponent(marker),
      "admin_directory",
      null,
    ],
    [
      "/admin/users/" + f.people.requester.id + "/history",
      "admin_history",
      f.people.requester.id,
    ],
    ["/admin/overview", "admin_overview", null],
    ["/admin/analytics", "admin_analytics", null],
    ["/admin/jobs?q=" + encodeURIComponent(marker), "admin_jobs", null],
    ["/admin/queues/incidents", "admin_queue.incidents", null],
    ["/admin/deletion-requests", "admin_privacy_queue", null],
    ["/admin/message-reports", "admin_message_queue", null],
    ["/admin/message-reports/" + reportId, "admin_message_evidence", reportId],
  ] as const;
}
beforeAll(() => waitForSharedIPBudget({ api: 90, auth: 8, mfa: 4 }), 65000);
beforeAll(async () => {
  f = await createRefundFixture();
  await pool.query(
    "insert into public.conversations(id,kind) values($1,'support')",
    [thread],
  );
  await pool.query(
    "insert into public.conversation_members(conversation_id,user_id) values($1,$2),($1,$3)",
    [thread, f.people.requester.id, f.people.practitioner.id],
  );
  const message = await one(
    pool,
    "insert into public.messages(conversation_id,author_id,client_message_id,body,status) values($1,$2,gen_random_uuid(),$3,'released') returning id",
    [thread, f.people.practitioner.id, marker],
  );
  const response = await api(
    "/messages/" + message.id + "/report",
    "requester",
    "POST",
    {
      category: "privacy",
      description: "Synthetic report for protected read auditing.",
    },
  );
  expect(response.status).toBe(201);
  reportId = response.data.id;
}, 30000);
afterAll(async () => {
  await pool.query(
    `alter table private.audit drop constraint if exists ${constraint}`,
  );
  if (f) {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
    await pool.query("delete from public.messages where conversation_id=$1", [
      thread,
    ]);
    await pool.query(
      "delete from public.conversation_members where conversation_id=$1",
      [thread],
    );
    await pool.query("delete from public.conversations where id=$1", [thread]);
    await cleanupRefundFixture(f, {
      resources: [thread, ...(reportId ? [reportId] : [])],
    });
  }
  await pool.end();
}, 30000);
it("records actor, target, purpose and allowed outcome for admin read paths without copying search or evidence content", async () => {
  for (const [path, scope, target] of paths()) {
    const before = (await receipts()).length;
    const response = await api(path);
    expect(response.status, path).toBe(200);
    expect(response.cache).toBe("no-store");
    const after = await receipts();
    expect(after, path).toHaveLength(before + 1);
    expect(after.at(-1)).toEqual({
      resource_id: target,
      detail: { scope, permission: "admin", outcome: "allowed" },
    });
    expect(JSON.stringify(after)).not.toContain(marker);
  }
  const legacy = await one(
    pool,
    "select count(*)::int n from private.audit where actor_id=$1 and resource_id=$2 and event='message.report_evidence_viewed'",
    [f.people.admin.id, reportId],
  );
  expect(legacy.n).toBe(1);
});
it("does not turn ordinary, unrelated or password-only sessions into administrator reads", async () => {
  const before = (await receipts()).length;
  for (const [path] of paths())
    for (const [who, status] of [
      ["", 401],
      ["requester", 403],
      ["practitioner", 403],
      ["password", 403],
    ] as const) {
      const response = await api(path, who);
      expect(response.status, who + " " + path).toBe(status);
      expect(response.data).not.toHaveProperty("items");
    }
  expect(await receipts()).toHaveLength(before);
});
it("fails closed when the read audit receipt cannot commit", async () => {
  const before = (await receipts()).length;
  await pool.query(
    `alter table private.audit add constraint ${constraint} check (actor_id<>'${f.people.admin.id}'::uuid or event<>'staff.protected_read' or detail->>'scope'<>'admin_directory') not valid`,
  );
  try {
    const response = await api("/admin/directory");
    expect(response.status).toBe(500);
    expect(response.data).toEqual({
      error: "Something went wrong. Please try again.",
    });
    expect(await receipts()).toHaveLength(before);
  } finally {
    await pool.query(`alter table private.audit drop constraint ${constraint}`);
  }
});
async function blockedRead(
  path: string,
  mutate: (holder: any) => Promise<void>,
) {
  const holder = await pool.connect();
  let pending: Promise<Awaited<ReturnType<typeof api>>> | undefined;
  try {
    await holder.query("begin");
    const pid = (await holder.query("select pg_backend_pid() pid")).rows[0].pid;
    await holder.query(
      "select id from public.profiles where id=$1 for update",
      [f.people.admin.id],
    );
    pending = api(path);
    await vi.waitFor(
      async () => {
        const waiting = await one(
          pool,
          "select count(*)::int n from pg_stat_activity where $1::int=any(pg_blocking_pids(pid)) and usename='pitchside_api'",
          [pid],
        );
        expect(waiting.n).toBeGreaterThan(0);
      },
      { timeout: 10000, interval: 25 },
    );
    await mutate(holder);
    await holder.query("commit");
    return await pending;
  } finally {
    await holder.query("rollback");
    holder.release();
    if (pending) await pending;
  }
}
it("rechecks administrator authority after waiting on the profile lock instead of returning an already-read directory", async () => {
  const before = (await receipts()).length;
  try {
    const response = await blockedRead("/admin/directory", (h) =>
      h.query("update public.profiles set is_admin=false where id=$1", [
        f.people.admin.id,
      ]),
    );
    expect(response.status).toBe(403);
    expect(response.data).not.toHaveProperty("items");
    expect(await receipts()).toHaveLength(before);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
}, 20000);
it("rejects a session revoked during an evidence read and commits neither generic nor legacy viewed receipts", async () => {
  const before = (await receipts()).length;
  const legacy = await one(
    pool,
    "select count(*)::int n from private.audit where actor_id=$1 and resource_id=$2 and event='message.report_evidence_viewed'",
    [f.people.admin.id, reportId],
  );
  const claims = JSON.parse(
    Buffer.from(f.people.admin.token.split(".")[1], "base64url").toString(),
  );
  const response = await blockedRead(
    "/admin/message-reports/" + reportId,
    (h) =>
      h.query("delete from auth.sessions where id=$1 and user_id=$2", [
        claims.session_id,
        f.people.admin.id,
      ]),
  );
  expect(response.status).toBe(403);
  expect(response.data).not.toHaveProperty("message");
  expect(await receipts()).toHaveLength(before);
  const after = await one(
    pool,
    "select count(*)::int n from private.audit where actor_id=$1 and resource_id=$2 and event='message.report_evidence_viewed'",
    [f.people.admin.id, reportId],
  );
  expect(after.n).toBe(legacy.n);
}, 20000);
