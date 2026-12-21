import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { reportContext } from "../apps/api/src/message-reports.ts";
import { canReceive, processEvents, emit } from "../apps/api/src/events.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
import { provisionalPolicy as policy } from "../packages/contracts/src/policies.ts";
let f: RefundFixture;
const thread = randomUUID(),
  privateDescription = "PRIVATE REPORT: review the inappropriate disclosure.",
  privateBody = "PRIVATE MESSAGE: synthetic evidence for testing only.",
  privateNote = "PRIVATE REVIEW: decision based on retained evidence.";
async function api(
  path: string,
  who = "requester",
  method = "GET",
  body?: any,
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(f.people[who]?.token
        ? { Authorization: `Bearer ${f.people[who].token}` }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function message(author = "practitioner", status = "released") {
  return one(
    pool,
    "insert into public.messages(conversation_id,author_id,client_message_id,body,status) values($1,$2,gen_random_uuid(),$3,$4) returning *",
    [thread, f.people[author].id, privateBody, status],
  );
}
const payload = { category: "privacy", description: privateDescription };
async function report() {
  const m = await message();
  const r = await api(`/messages/${m.id}/report`, "requester", "POST", payload);
  expect(r.status).toBe(201);
  return { m, r: r.data };
}
async function review(r: any, action = "dismissed", who = "admin") {
  return api(`/admin/message-reports/${r.id}/review`, who, "POST", {
    revision: r.revision,
    action,
    internal_note: privateNote,
  });
}
async function event(id: string, type: string) {
  return one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2",
    [id, type],
  );
}
beforeAll(() => waitForSharedIPBudget({ api: 170, auth: 6, mfa: 3 }), 65000);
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
}, 30000);
afterAll(async () => {
  if (f) {
    await pool.query("delete from public.messages where conversation_id=$1", [
      thread,
    ]);
    await pool.query(
      "delete from public.conversation_members where conversation_id=$1",
      [thread],
    );
    await pool.query("delete from public.conversations where id=$1", [thread]);
    await cleanupRefundFixture(f);
  }
  await pool.end();
}, 30000);
it("accepts only a currently readable released message from another author", async () => {
  const m = await message();
  expect(
    (await api(`/messages/${m.id}/report`, "", "POST", payload)).status,
  ).toBe(401);
  for (const who of ["practitioner", "admin"])
    expect(
      (await api(`/messages/${m.id}/report`, who, "POST", payload)).status,
    ).toBe(404);
  for (const state of ["pending", "rejected"]) {
    const hidden = await message("practitioner", state);
    expect(
      (await api(`/messages/${hidden.id}/report`, "requester", "POST", payload))
        .status,
    ).toBe(404);
  }
  expect(
    (
      await api(
        `/messages/${randomUUID()}/report`,
        "requester",
        "POST",
        payload,
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await api(`/messages/${m.id}/report`, "requester", "POST", {
        ...payload,
        description: "short",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await api(`/messages/${m.id}/report`, "requester", "POST", {
        ...payload,
        reporter_id: f.people.admin.id,
      })
    ).status,
  ).toBe(400);
});
it("deduplicates concurrent identical intake and rejects changed retries without extra events", async () => {
  const m = await message(),
    rs = await Promise.all(
      [1, 2, 3].map(() =>
        api(`/messages/${m.id}/report`, "requester", "POST", payload),
      ),
    );
  expect(rs.map((r) => r.status)).toEqual([201, 201, 201]);
  expect(new Set(rs.map((r) => r.data.id)).size).toBe(1);
  expect(
    (
      await api(`/messages/${m.id}/report`, "requester", "POST", {
        ...payload,
        category: "spam",
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.outbox where resource_id=$1",
        [rs[0].data.id],
      )
    ).n,
  ).toBe(1);
});
it("requires independent live MFA administration and isolates reporter and author projections", async () => {
  const { r } = await report();
  for (const who of ["", "requester", "practitioner", "password"]) {
    expect((await api("/admin/message-reports", who)).status).toBe(
      who ? 403 : 401,
    );
    expect((await review(r, "dismissed", who)).status).toBe(who ? 403 : 401);
  }
  expect((await api(`/message-reports/${r.id}`, "practitioner")).status).toBe(
    404,
  );
  expect((await api(`/message-reports/${r.id}`, "admin")).status).toBe(404);
  const own = (await api(`/message-reports/${r.id}`)).data;
  expect(own.description).toBe(privateDescription);
  expect(own).not.toHaveProperty("message");
  expect(own).not.toHaveProperty("reporter_id");
  const queue = (await api("/admin/message-reports", "admin")).data;
  expect(JSON.stringify(queue)).not.toContain(privateDescription);
  expect(JSON.stringify(queue)).not.toContain(privateBody);
  const evidence = await api(`/admin/message-reports/${r.id}`, "admin");
  expect(evidence.status).toBe(200);
  expect(evidence.data.message.body).toBe(privateBody);
  const log = await one(
    pool,
    "select detail from private.audit where resource_id=$1 and event='message.report_evidence_viewed'",
    [r.id],
  );
  expect(log.detail).toEqual({});
});
it("keeps an administrator who authored the message out of intake notifications and private evidence", async () => {
  const m = await message("admin");
  const r = await api(`/messages/${m.id}/report`, "requester", "POST", payload);
  expect(r.status).toBe(201);
  const e = await event(r.data.id, "message.reported");
  expect(e.recipient_ids).not.toContain(f.people.admin.id);
  expect(
    (await api(`/admin/message-reports/${r.data.id}`, "admin")).status,
  ).toBe(404);
  expect((await review(r.data)).status).toBe(404);
  expect(
    (await api("/admin/message-reports", "admin")).data.items.some(
      (x: any) => x.id === r.data.id,
    ),
  ).toBe(false);
});
it("prevents a reporter with administrator authority from adjudicating their own report", async () => {
  await pool.query(
    "insert into public.conversation_members(conversation_id,user_id) values($1,$2)",
    [thread, f.people.admin.id],
  );
  try {
    const m = await message(),
      r = await api(`/messages/${m.id}/report`, "admin", "POST", payload);
    expect(r.status).toBe(201);
    expect((await review(r.data)).status).toBe(404);
    expect(
      (await api(`/message-reports/${r.data.id}`, "admin")).data.mine,
    ).toBe(true);
  } finally {
    await pool.query(
      "delete from public.conversation_members where conversation_id=$1 and user_id=$2",
      [thread, f.people.admin.id],
    );
  }
});
it("delivers safe reporter and staff receipt emails with exact web/native routes", async () => {
  const { r } = await report(),
    e = await event(r.id, "message.reported");
  for (const who of ["requester", "admin"]) {
    const { delivery } = await waitForNotificationCapture(
      e.id,
      f.people[who].id,
    );
    expect(delivery.body).not.toContain(privateDescription);
    expect(delivery.body).not.toContain(privateBody);
    const ctx = await reportContext(pool, e, f.people[who].id);
    expect(delivery.href).toBe(ctx?.href);
    expect(mobileNotificationRoute(delivery.href)).toBe(
      who === "admin"
        ? `/admin/message-reports?report=${r.id}`
        : `/message-reports?id=${r.id}`,
    );
  }
  expect(e.metadata).toEqual({ revision: 1 });
  expect(await reportContext(pool, e, f.people.practitioner.id)).toBeNull();
});
it("records each review phase once, hides removed content and sends separate generic author outcome", async () => {
  const { m, r } = await report();
  const first = await review(r, "reviewing");
  expect(first.status).toBe(200);
  const reviewing = await event(r.id, "message.report_reviewing");
  await waitForNotificationCapture(reviewing.id, f.people.requester.id);
  const done = await review(first.data, "removed");
  expect(done.status).toBe(200);
  expect((await review(first.data, "removed")).status).toBe(409);
  expect(
    (await api(`/admin/messages/${m.id}`, "admin", "POST", { approve: true }))
      .status,
  ).toBe(409);
  const ms = (await api(`/conversations/${thread}/messages`)).data.messages;
  expect(ms.some((x: any) => x.id === m.id)).toBe(false);
  const ownHistory = (
    await api(`/conversations/${thread}/messages`, "practitioner")
  ).data.messages;
  expect(ownHistory.find((x: any) => x.id === m.id).removed_after_review).toBe(
    true,
  );
  const initialPending = await message("practitioner", "pending");
  const pendingHistory = (
    await api(`/conversations/${thread}/messages`, "practitioner")
  ).data.messages;
  expect(
    pendingHistory.find((x: any) => x.id === initialPending.id)
      .removed_after_review,
  ).toBe(false);
  const outcome = await api(`/message-reports/${r.id}`, "practitioner");
  expect(outcome.status).toBe(200);
  expect(Object.keys(outcome.data).sort()).toEqual([
    "id",
    "mine",
    "outcome",
    "reviewed_at",
    "status",
  ]);
  const list = (await api("/message-reports", "practitioner")).data.items.find(
    (x: any) => x.id === r.id,
  );
  expect(list.category).toBeNull();
  for (const [type, who] of [
    ["message.report_resolved", "requester"],
    ["message.report_removed", "practitioner"],
  ]) {
    const e = await event(r.id, type),
      { delivery } = await waitForNotificationCapture(e.id, f.people[who].id);
    expect(delivery.body).not.toContain(privateNote);
    expect(delivery.body).not.toContain(privateDescription);
    expect(delivery.href).toBe(`/message-reports?id=${r.id}`);
  }
  expect(
    await reportContext(pool, reviewing, f.people.requester.id),
  ).toBeNull();
});
it("allows one concurrent decision and rejects terminal or stale revisions", async () => {
  const { r } = await report(),
    rs = await Promise.all([review(r), review(r, "reviewing")]);
  expect(rs.map((x) => x.status).sort()).toEqual([200, 409]);
  const snap = await one(
    pool,
    "select * from private.message_reports where id=$1",
    [r.id],
  );
  if (snap.status === "reviewing")
    expect((await review(snap)).status).toBe(200);
  const closed = await one(
    pool,
    "select * from private.message_reports where id=$1",
    [r.id],
  );
  expect((await review(closed, "removed")).status).toBe(409);
});
it("rechecks current staff and recipient access for delayed email and push", async () => {
  const { r } = await report(),
    e = await event(r.id, "message.reported");
  await waitForNotificationCapture(e.id, f.people.admin.id);
  const d = await one(
    pool,
    "select d.*,p.email,p.is_admin,p.account_state from private.deliveries d join public.notifications n on n.id=d.notification_id join public.profiles p on p.id=d.user_id where n.event_id=$1 and d.user_id=$2 and channel='email'",
    [e.id, f.people.admin.id],
  );
  d.event_id = e.id;
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect(await canReceive(pool, d)).toBe(false);
    expect(await canReceive(pool, d, "push")).toBe(false);
    expect((await review(r)).status).toBe(403);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect(await reportContext(pool, e, f.people.requester.id)).toBeNull();
    const m = await message();
    expect(
      (await api(`/messages/${m.id}/report`, "requester", "POST", payload))
        .status,
    ).toBe(403);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
});
it("keeps a self-owned report receipt after thread access is removed without exposing evidence", async () => {
  const { r } = await report(),
    m = await message();
  await pool.query(
    "delete from public.conversation_members where conversation_id=$1 and user_id=$2",
    [thread, f.people.requester.id],
  );
  try {
    expect(
      (await api(`/messages/${m.id}/report`, "requester", "POST", payload))
        .status,
    ).toBe(404);
    const receipt = await api(`/message-reports/${r.id}`);
    expect(receipt.status).toBe(200);
    expect(receipt.data).not.toHaveProperty("message");
  } finally {
    await pool.query(
      "insert into public.conversation_members(conversation_id,user_id) values($1,$2)",
      [thread, f.people.requester.id],
    );
  }
});
it("rolls intake and decisions back when their outbox event cannot commit", async () => {
  const { r } = await report(),
    m = await message();
  await pool.query(
    "alter table private.outbox add constraint qa_message_report_event check(resource_type<>'message_report') not valid",
  );
  try {
    expect(
      (await api(`/messages/${m.id}/report`, "requester", "POST", payload))
        .status,
    ).toBe(500);
    expect((await review(r, "removed")).status).toBe(500);
    expect(
      await one(
        pool,
        "select id from private.message_reports where message_id=$1",
        [m.id],
      ),
    ).toBeUndefined();
    expect(
      await one(
        pool,
        "select status,revision from private.message_reports where id=$1",
        [r.id],
      ),
    ).toEqual({ status: "open", revision: 1 });
    expect(
      await one(
        pool,
        "select id from private.message_report_reviews where report_id=$1",
        [r.id],
      ),
    ).toBeUndefined();
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint qa_message_report_event",
    );
  }
});
it("keeps database evidence private and runtime ownership fields immutable", async () => {
  for (const role of ["anon", "authenticated"]) {
    const p = await one(
      pool,
      "select has_table_privilege($1,'private.message_reports','select') reports,has_table_privilege($1,'private.message_report_reviews','select') reviews",
      [role],
    );
    expect(p).toEqual({ reports: false, reviews: false });
  }
  const p = await one(
    pool,
    "select has_column_privilege('pitchside_api','private.message_reports','description','update') description,has_column_privilege('pitchside_api','private.message_reports','reporter_id','update') reporter,has_column_privilege('pitchside_api','private.message_reports','status','update') status",
  );
  expect(p).toEqual({ description: false, reporter: false, status: true });
});
it("exports only the reporters own report details, never other evidence or review notes", async () => {
  const { r } = await report();
  await review(r);
  const archive = JSON.parse(
    (await buildAccountExport(pool, f.people.requester.id)).payload,
  );
  expect(archive.sections.message_reports.some((x: any) => x.id === r.id)).toBe(
    true,
  );
  expect(JSON.stringify(archive.sections.message_reports)).not.toContain(
    privateNote,
  );
  expect(JSON.stringify(archive.sections.message_reports)).not.toContain(
    privateBody,
  );
  const author = JSON.parse(
    (await buildAccountExport(pool, f.people.practitioner.id)).payload,
  );
  expect(author.sections.message_reports).toEqual([]);
});
it("enforces the report limit atomically across simultaneous different messages", async () => {
  const prior = await rows(
    pool,
    "select id,created_at from private.message_reports where reporter_id=$1",
    [f.people.requester.id],
  );
  await pool.query(
    "update private.message_reports set created_at=now()-interval '2 days' where reporter_id=$1",
    [f.people.requester.id],
  );
  const inserted: string[] = [];
  try {
    for (let i = 0; i < policy.messageReportsPerDay - 1; i++) {
      const m = await message();
      inserted.push(m.id);
      await pool.query(
        "insert into private.message_reports(message_id,reporter_id,category,description) values($1,$2,'spam','Synthetic limit fixture')",
        [m.id, f.people.requester.id],
      );
    }
    const ms = await Promise.all([message(), message()]);
    inserted.push(...ms.map((m) => m.id));
    const rs = await Promise.all(
      ms.map((m) =>
        api(`/messages/${m.id}/report`, "requester", "POST", payload),
      ),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([201, 429]);
  } finally {
    await pool.query("delete from public.messages where id=any($1::uuid[])", [
      inserted,
    ]);
    for (const r of prior)
      await pool.query(
        "update private.message_reports set created_at=$2 where id=$1",
        [r.id, r.created_at],
      );
  }
});
it("clears report and review free text on the account-closure transition", async () => {
  const { r } = await report();
  await review(r);
  await transaction(async (db) => {
    await db.query(
      "update public.profiles set account_state='closed' where id=$1",
      [f.people.requester.id],
    );
    expect(
      (
        await one(
          db,
          "select description,evidence_cleared_at from private.message_reports where id=$1",
          [r.id],
        )
      ).description,
    ).toBe("");
    expect(
      (
        await one(
          db,
          "select internal_note from private.message_report_reviews where report_id=$1",
          [r.id],
        )
      ).internal_note,
    ).toBe("");
    await db.query(
      "update public.profiles set account_state='active' where id=$1",
      [f.people.requester.id],
    );
  });
});
it("allowlists report notification destinations and rejects malformed or external paths", () => {
  const id = randomUUID();
  expect(mobileNotificationRoute(`/message-reports?id=${id}`)).toBe(
    `/message-reports?id=${id}`,
  );
  expect(
    mobileNotificationRoute(`/admin?tab=message_reports&report=${id}`),
  ).toBe(`/admin/message-reports?report=${id}`);
  for (const url of [
    `https://elsewhere.test/message-reports?id=${id}`,
    `/message-reports?id=${id}&next=https://evil.test`,
    "/admin?tab=message_reports&report=bad",
  ])
    expect(mobileNotificationRoute(url)).toBe("/profile");
});
it("suppresses delayed message notifications after a report removes the message", async () => {
  const { r, m } = await report();
  await transaction((db) =>
    emit(
      db,
      "message.support_released",
      "conversation",
      thread,
      f.people.practitioner.id,
      [f.people.requester.id],
      { message_id: m.id },
    ),
  );
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and metadata->>'message_id'=$2",
    [thread, m.id],
  );
  await pool.query(
    "update private.outbox set next_attempt_at=now()+interval '1 hour' where id=$1",
    [e.id],
  );
  expect((await review(r, "removed")).status).toBe(200);
  expect(
    await canReceive(
      pool,
      {
        event_id: e.id,
        user_id: f.people.requester.id,
        email: f.people.requester.email,
        account_state: "active",
      },
      "push",
    ),
  ).toBe(false);
  await pool.query(
    "update private.outbox set next_attempt_at=now() where id=$1",
    [e.id],
  );
  await processEvents();
  // Any fanout that won before removal remains generic; later dispatch is denied.
  expect(
    await canReceive(pool, {
      event_id: e.id,
      user_id: f.people.requester.id,
      email: f.people.requester.email,
      account_state: "active",
    }),
  ).toBe(false);
});
it("checks current club owner/manager membership rather than persisted reader state", async () => {
  const org = await one(
      pool,
      "insert into public.organisations(name,county) values('Report QA club','Dublin') returning id",
    ),
    job = await one(
      pool,
      "insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,arrival_at,ends_at) values($1,$1,$2,'Report QA fixture','Rugby','Dublin','Test ground',now()+interval '20 days',now()+interval '20 days',now()+interval '20 days 2 hours') returning id",
      [f.people.requester.id, org.id],
    );
  await pool.query("update public.conversations set job_id=$2 where id=$1", [
    thread,
    job.id,
  ]);
  try {
    for (const role of ["owner", "manager", "finance"]) {
      await pool.query(
        "insert into public.memberships(organisation_id,user_id,role) values($1,$2,$3) on conflict(organisation_id,user_id) do update set role=excluded.role",
        [org.id, f.people.requester.id, role],
      );
      const m = await message();
      expect(
        (await api(`/messages/${m.id}/report`, "requester", "POST", payload))
          .status,
      ).toBe(role === "finance" ? 404 : 201);
    }
    await pool.query(
      "delete from public.memberships where organisation_id=$1",
      [org.id],
    );
    const m = await message();
    expect(
      (await api(`/messages/${m.id}/report`, "requester", "POST", payload))
        .status,
    ).toBe(404);
  } finally {
    await pool.query(
      "update public.conversations set job_id=null where id=$1",
      [thread],
    );
    await pool.query("delete from public.jobs where id=$1", [job.id]);
    await pool.query("delete from public.organisations where id=$1", [org.id]);
  }
});
it("paginates private self and independent admin queues without missing reports or exposing evidence", async () => {
  const ids: string[] = [];
  try {
    for (let i = 0; i < 30; i++) {
      const m = await message();
      ids.push(m.id);
      await pool.query(
        "insert into private.message_reports(message_id,reporter_id,category,description,created_at) values($1,$2,'spam','Private pagination evidence',now()-interval '3 days')",
        [m.id, f.people.requester.id],
      );
    }
    for (const [path, who] of [
      ["/message-reports", "requester"],
      ["/admin/message-reports?status=all", "admin"],
    ]) {
      const seen: string[] = [];
      let cursor = "";
      for (let i = 0; i < 5; i++) {
        const r = await api(
          path +
            (cursor
              ? (path.includes("?") ? "&" : "?") + "before=" + cursor
              : ""),
          who,
        );
        expect(r.status).toBe(200);
        expect(r.data.items.length).toBeLessThanOrEqual(25);
        expect(JSON.stringify(r.data)).not.toContain(
          "Private pagination evidence",
        );
        seen.push(...r.data.items.map((x: any) => x.id));
        cursor = r.data.next_cursor;
        if (!cursor) break;
      }
      expect(new Set(seen).size).toBe(seen.length);
      const expected = await rows(
        pool,
        "select id from private.message_reports where message_id=any($1::uuid[])",
        [ids],
      );
      for (const r of expected) expect(seen).toContain(r.id);
    }
  } finally {
    await pool.query("delete from public.messages where id=any($1::uuid[])", [
      ids,
    ]);
  }
});
it("denies report creation and receipt reads for an inactive account", async () => {
  const m = await message();
  await pool.query(
    "update public.profiles set account_state='closing' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect(
      (await api(`/messages/${m.id}/report`, "requester", "POST", payload))
        .status,
    ).toBe(403);
    expect((await api("/message-reports")).status).toBe(403);
  } finally {
    await pool.query(
      "update public.profiles set account_state='active' where id=$1",
      [f.people.requester.id],
    );
  }
});
