import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, afterEach, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import {
  respondToActivity,
  resolveSecurityReview,
  securityActivityContext,
} from "../apps/api/src/security-activity.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { notificationVisibility } from "../apps/api/src/operations-alerts.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
let f: RefundFixture;
const ids: string[] = [],
  incidents: string[] = [];
const sid = (token: string) =>
  JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString())
    .session_id;
const actor = (key = "requester") => ({
  ...f.people[key],
  mfa_verified: key === "admin",
});
const state = (id: string) =>
  one(pool, "select * from private.security_activity_reports where id=$1", [
    id,
  ]);
const notices = (id: string) =>
  rows(
    pool,
    "select * from private.outbox where resource_type='security_activity_report' and resource_id=$1 order by created_at,id",
    [id],
  );
async function risk(real = false) {
  const uid = f.people.requester.id;
  await pool.query("delete from private.password_risk_state where user_id=$1", [
    uid,
  ]);
  if (real) {
    for (let i = 0; i < 5; i++)
      expect(
        (
          await createAuthClient().auth.signInWithPassword({
            email: f.people.requester.email,
            password: "IncorrectSyntheticPassword!",
          })
        ).error,
      ).toBeTruthy();
    expect(
      (
        await createAuthClient().auth.signInWithPassword({
          email: f.people.requester.email,
          password: localDemoPassword(),
        })
      ).error,
    ).toBeNull();
  } else
    await transaction(async (db) => {
      for (let i = 0; i < 5; i++)
        await db.query("select private.password_risk_hook($1::jsonb)", [
          { user_id: uid, valid: false },
        ]);
      await db.query("select private.password_risk_hook($1::jsonb)", [
        { user_id: uid, valid: true },
      ]);
    });
  const e = await one(
    pool,
    "select * from private.outbox where event_type='auth.suspicious_session' and resource_id=$1 order by created_at desc,id desc limit 1",
    [uid],
  );
  expect(e).toBeTruthy();
  ids.push(e.id);
  return e;
}
async function respond(id: string, action = "report", version = 0) {
  const result = await transaction((db) =>
    respondToActivity(db, actor(), sid(f.people.requester.token), id, {
      action,
      expected_version: version,
    }),
  );
  const s = await state(id);
  if (s.incident_id && !incidents.includes(s.incident_id))
    incidents.push(s.incident_id);
  return result;
}
async function call(path: string, who = "requester", body?: any) {
  const response = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}
beforeAll(async () => {
  f = await createRefundFixture();
}, 30000);
afterEach(async () => {
  await pool.query(
    "update public.profiles set account_state='active',verification_status='verified' where id=any($1::uuid[])",
    [[f.people.requester.id, f.people.admin.id]],
  );
});
afterAll(async () => {
  if (f) {
    await cleanupRefundFixture(f, { resources: [...ids, ...incidents] });
    await pool.query(
      "delete from private.operational_incidents where id=any($1::uuid[])",
      [incidents],
    );
  }
  await pool.end();
});
it("actual Auth signal → owner report → MFA-admin review → response produces exact local email for each phase", async () => {
  const e = await risk(true);
  await pool.query("update public.profiles set notifications=$2 where id=$1", [
    f.people.requester.id,
    { discovery: false, messages: false, push: false },
  ]);
  const intake = await call(
    `/me/security-activity/${e.id}/respond`,
    "requester",
    { action: "report", expected_version: 0 },
  );
  expect(intake.status).toBe(200);
  const s = await state(e.id);
  incidents.push(s.incident_id);
  const opened = (await notices(e.id))[0];
  expect(opened.event_type).toBe("auth.activity_reported");
  const receipt = await waitForNotificationCapture(
    opened.id,
    f.people.requester.id,
  );
  expect(receipt.delivery.href).toBe("/settings");
  expect(receipt.delivery.body).not.toContain(f.people.admin.email);
  const incident = await one(
    pool,
    "select * from private.operational_incidents where id=$1",
    [s.incident_id],
  );
  const adminEvent = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='ops.security_incident'",
    [s.incident_id],
  );
  expect(adminEvent.recipient_ids).toContain(f.people.admin.id);
  expect(adminEvent.recipient_ids).not.toContain(f.people.requester.id);
  await waitForNotificationCapture(adminEvent.id, f.people.admin.id);
  const ack = await call(
    `/admin/incidents/${s.incident_id}/acknowledge`,
    "admin",
    {
      revision: incident.revision,
      reason: "Private investigation note: synthetic test only",
    },
  );
  expect(ack.status).toBe(200);
  const review = (await notices(e.id)).find(
    (n) => n.event_type === "auth.security_review_started",
  );
  await waitForNotificationCapture(review.id, f.people.requester.id);
  expect((await state(e.id)).status).toBe("in_review");
  const note =
    "Review completed. Please reset your password and end any sign-ins you do not recognise.";
  const resolution = { expected_version: 2, public_note: note };
  expect(
    (
      await call(
        `/admin/incidents/${s.incident_id}/security-resolution`,
        "admin",
        resolution,
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await call(
        `/admin/incidents/${s.incident_id}/security-resolution`,
        "admin",
        resolution,
      )
    ).body.replayed,
  ).toBe(true);
  const complete = (await notices(e.id)).find(
    (n) => n.event_type === "auth.security_review_resolved",
  );
  const capture = await waitForNotificationCapture(
    complete.id,
    f.people.requester.id,
  );
  expect(capture.delivery.body).not.toContain(note);
  expect(capture.delivery.body).not.toContain("Private investigation");
  expect((await notices(e.id)).map((n) => n.event_type)).toEqual([
    "auth.activity_reported",
    "auth.security_review_started",
    "auth.security_review_resolved",
  ]);
  const owner = await call("/me/security-activity");
  const row = owner.body.items.find((x: any) => x.id === e.id);
  expect(row.public_note).toBe(note);
  expect(JSON.stringify(row)).not.toContain("actor_id");
  expect(JSON.stringify(owner.body)).not.toContain("Private investigation");
  expect(
    (
      await one(
        pool,
        "select status from private.operational_incidents where id=$1",
        [s.incident_id],
      )
    ).status,
  ).toBe("recovered");
  expect(mobileNotificationRoute("/settings")).toBe("/profile/settings");
}, 30000);
it("recognise is owner-only and exactly once; owner can subsequently escalate the same alert", async () => {
  const e = await risk();
  const r = await Promise.all(
    Array.from({ length: 4 }, () => respond(e.id, "recognise")),
  );
  expect(r.filter((x) => !x.replayed)).toHaveLength(1);
  expect((await state(e.id)).incident_id).toBeNull();
  const n = (await notices(e.id))[0];
  expect(n.event_type).toBe("auth.activity_recognised");
  await waitForNotificationCapture(n.id, f.people.requester.id);
  await respond(e.id, "report", 1);
  expect((await state(e.id)).status).toBe("open");
  expect(await notices(e.id)).toHaveLength(2);
  expect((await respond(e.id, "recognise", 0)).replayed).toBe(true);
}, 20000);
it("concurrent reports open one incident and reject a conflicting response/version", async () => {
  const e = await risk();
  const r = await Promise.all(Array.from({ length: 5 }, () => respond(e.id)));
  expect(r.filter((x) => !x.replayed)).toHaveLength(1);
  expect(await notices(e.id)).toHaveLength(1);
  await expect(respond(e.id, "recognise")).rejects.toMatchObject({
    status: 409,
  });
  await expect(respond(e.id, "report", 9)).rejects.toMatchObject({
    status: 409,
  });
});
it("rejects foreign, absent and malformed source responses without creating reports", async () => {
  const e = await risk();
  expect((await call("/me/security-activity", "")).status).toBe(401);
  expect(
    (
      await call(`/me/security-activity/${e.id}/respond`, "practitioner", {
        action: "report",
        expected_version: 0,
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await call(
        `/me/security-activity/${randomUUID()}/respond`,
        "practitioner",
        { action: "report", expected_version: 0 },
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await call(`/me/security-activity/${e.id}/respond`, "practitioner", {
        action: "report",
        expected_version: 0,
        user_id: f.people.requester.id,
      })
    ).status,
  ).toBe(400);
  expect(
    (await call("/me/security-activity", "practitioner")).body.items,
  ).toEqual([]);
  expect(await state(e.id)).toBeUndefined();
});
it("resolution requires current full-admin MFA and review acknowledgement; stale decisions fail", async () => {
  const e = await risk();
  await respond(e.id);
  const s = await state(e.id);
  const input = {
    expected_version: 1,
    public_note: "Synthetic review completed with owner guidance.",
  };
  for (const who of ["requester", "password"])
    expect(
      (
        await call(
          `/admin/incidents/${s.incident_id}/security-resolution`,
          who,
          input,
        )
      ).status,
    ).toBe(403);
  expect(
    (
      await call(
        `/admin/incidents/${s.incident_id}/security-resolution`,
        "admin",
        input,
      )
    ).status,
  ).toBe(409);
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  await expect(
    transaction((db) =>
      resolveSecurityReview(
        db,
        actor("admin"),
        sid(f.people.admin.token),
        s.incident_id,
        input,
      ),
    ),
  ).rejects.toMatchObject({ status: 403 });
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    f.people.admin.id,
  ]);
  expect((await state(e.id)).status).toBe("open");
});
it("atomic rollback removes report, incident and notices when the owner transition cannot commit", async () => {
  const e = await risk();
  await pool.query(
    `alter table private.security_activity_transitions add constraint security_activity_qa_fault check(report_id<>'${e.id}'::uuid) not valid`,
  );
  try {
    await expect(respond(e.id)).rejects.toBeTruthy();
  } finally {
    await pool.query(
      "alter table private.security_activity_transitions drop constraint security_activity_qa_fault",
    );
  }
  expect(await state(e.id)).toBeUndefined();
  expect(await notices(e.id)).toHaveLength(0);
  expect(
    await one(
      pool,
      "select id from private.operational_incidents where source_key=$1",
      [`owner-report:${e.id}`],
    ),
  ).toBeUndefined();
});
it("dispatch and inbox guards reject foreign or forged receipts and suppress closed/suspended owners", async () => {
  const e = await risk();
  await respond(e.id);
  const n = (await notices(e.id))[0];
  expect(
    await securityActivityContext(pool, n, f.people.practitioner.id),
  ).toBeNull();
  expect(
    await securityActivityContext(
      pool,
      { ...n, actor_id: f.people.practitioner.id },
      f.people.requester.id,
    ),
  ).toBeNull();
  expect(
    await securityActivityContext(
      pool,
      { ...n, metadata: { report_version: 99 } },
      f.people.requester.id,
    ),
  ).toBeNull();
  const cap = await waitForNotificationCapture(n.id, f.people.requester.id);
  for (const status of ["suspended", "closed"]) {
    await pool.query(
      status === "suspended"
        ? "update public.profiles set verification_status='suspended' where id=$1"
        : "update public.profiles set verification_status='verified',account_state='closed' where id=$1",
      [f.people.requester.id],
    );
    expect(
      await securityActivityContext(pool, n, f.people.requester.id),
    ).toBeNull();
    expect(
      await one(
        pool,
        `select 1 from public.notifications n where n.id=$1 and ${notificationVisibility}`,
        [cap.delivery.notification_id],
      ),
    ).toBeUndefined();
    await expect(respond(e.id)).rejects.toMatchObject({ status: 403 });
  }
}, 20000);
it("direct Data API exposes only own security notices; private report and transition tables are denied", async () => {
  const e = await risk();
  await respond(e.id);
  const n = (await notices(e.id))[0];
  await waitForNotificationCapture(n.id, f.people.requester.id);
  async function data(who: string) {
    const r = await fetch(
      process.env.SUPABASE_URL +
        `/rest/v1/notifications?event_id=eq.${n.id}&select=id`,
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          Authorization: `Bearer ${f.people[who].token}`,
        },
      },
    );
    return r.json();
  }
  expect(await data("requester")).toHaveLength(1);
  expect(await data("practitioner")).toEqual([]);
  expect(await data("admin")).toEqual([]);
  for (const role of ["anon", "authenticated"])
    for (const table of [
      "security_activity_reports",
      "security_activity_transitions",
    ])
      expect(
        (
          await one(
            pool,
            "select has_table_privilege($1,$2,'SELECT') allowed",
            [role, `private.${table}`],
          )
        ).allowed,
      ).toBe(false);
  await pool.query(
    "update public.profiles set account_state='closed' where id=$1",
    [f.people.requester.id],
  );
  expect(await data("requester")).toEqual([]);
}, 20000);
it("owner activity export includes public responses but no admin identity or private acknowledgement", async () => {
  const result = await buildAccountExport(pool, f.people.requester.id);
  const encoded = typeof result === "string" ? result : JSON.stringify(result);
  expect(encoded).toContain("security_activity");
  expect(encoded).not.toContain("Private investigation note");
  const report = await rows(
    pool,
    "select user_id,id from private.security_activity_reports where user_id=$1",
    [f.people.requester.id],
  );
  expect(report.length).toBeGreaterThan(0);
});
it("current session is required even when the actor profile is still active", async () => {
  const e = await risk();
  await expect(
    transaction((db) =>
      respondToActivity(db, actor(), randomUUID(), e.id, {
        action: "report",
        expected_version: 0,
      }),
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect(await state(e.id)).toBeUndefined();
});

it("email and push recheck current owner access and never leak the report to a different recipient", async () => {
  const e = await risk();
  await respond(e.id);
  const n = (await notices(e.id))[0];
  const d = {
    event_id: n.id,
    user_id: f.people.requester.id,
    email: f.people.requester.email,
    account_state: "active",
    category: "SECURITY",
  };
  expect(await canReceive(pool, d, "email")).toBe(true);
  expect(await canReceive(pool, d, "push")).toBe(true);
  expect(
    await canReceive(
      pool,
      { ...d, user_id: f.people.practitioner.id },
      "email",
    ),
  ).toBe(false);
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [d.user_id],
  );
  expect(await canReceive(pool, d, "email")).toBe(false);
  expect(await canReceive(pool, d, "push")).toBe(false);
});

it("resolution rollback leaves the review open and stale or conflicting resolutions cannot overwrite an outcome", async () => {
  const e = await risk();
  await respond(e.id);
  const s = await state(e.id);
  expect(
    (
      await call(`/admin/incidents/${s.incident_id}/acknowledge`, "admin", {
        revision: 1,
        reason: "Reviewing the synthetic account activity report",
      })
    ).status,
  ).toBe(200);
  const command = {
    expected_version: 2,
    public_note:
      "Synthetic review finished. Follow the account security guidance.",
  };
  await pool.query(
    `alter table private.security_activity_transitions add constraint security_activity_qa_resolution check(not(report_id='${e.id}'::uuid and action='resolve')) not valid`,
  );
  try {
    await expect(
      transaction((db) =>
        resolveSecurityReview(
          db,
          actor("admin"),
          sid(f.people.admin.token),
          s.incident_id,
          command,
        ),
      ),
    ).rejects.toBeTruthy();
  } finally {
    await pool.query(
      "alter table private.security_activity_transitions drop constraint security_activity_qa_resolution",
    );
  }
  expect((await state(e.id)).status).toBe("in_review");
  expect(
    (
      await one(
        pool,
        "select status from private.operational_incidents where id=$1",
        [s.incident_id],
      )
    ).status,
  ).toBe("acknowledged");
  await transaction((db) =>
    resolveSecurityReview(
      db,
      actor("admin"),
      sid(f.people.admin.token),
      s.incident_id,
      command,
    ),
  );
  await expect(
    transaction((db) =>
      resolveSecurityReview(
        db,
        actor("admin"),
        sid(f.people.admin.token),
        s.incident_id,
        {
          ...command,
          public_note:
            "A different outcome must never replace the committed response.",
        },
      ),
    ),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await notices(e.id)).filter(
      (n) => n.event_type === "auth.security_review_resolved",
    ),
  ).toHaveLength(1);
});

it("all alerts remain reachable through owner-bound cursors with no duplicate page items", async () => {
  const first = await call("/me/security-activity");
  expect(first.status).toBe(200);
  const needed = first.body.page_size + 2 - first.body.total;
  for (let i = 0; i < needed; i++) await risk();
  const a = await call("/me/security-activity");
  expect(a.body.next_cursor).toBeTruthy();
  const b = await call(
    "/me/security-activity?after=" + encodeURIComponent(a.body.next_cursor),
  );
  expect(b.status).toBe(200);
  expect(b.body.items.length).toBeGreaterThan(0);
  expect(
    new Set([...a.body.items, ...b.body.items].map((x) => x.id)).size,
  ).toBe(a.body.items.length + b.body.items.length);
  expect(
    (
      await call(
        "/me/security-activity?after=" + encodeURIComponent(a.body.next_cursor),
        "practitioner",
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await call(
        "/me/security-activity?before=" +
          encodeURIComponent(b.body.previous_cursor),
      )
    ).body.items.map((x: any) => x.id),
  ).toEqual(a.body.items.map((x: any) => x.id));
}, 20000);

it("per-owner response budget applies to case variants without exposing another owner’s activity", async () => {
  const statuses = [];
  for (let i = 0; i < 6; i++)
    statuses.push(
      (
        await call(
          `/ME/security-activity/${randomUUID()}/RESPOND`,
          "practitioner",
          { action: "report", expected_version: 0 },
        )
      ).status,
    );
  expect(statuses).toContain(429);
  expect(statuses.at(-1)).toBe(429);
});

it("rejects short Unicode and invalid PostgreSQL text before changing a security review", async () => {
  const e = await risk();
  await respond(e.id);
  const report = await state(e.id);
  expect(
    (
      await call(
        `/admin/incidents/${report.incident_id}/acknowledge`,
        "admin",
        {
          revision: 1,
          reason: "Reviewing synthetic Unicode input handling",
        },
      )
    ).status,
  ).toBe(200);
  const before = await notices(e.id);
  for (const public_note of [
    "😀".repeat(5),
    "Review\u0000completed",
    "Review\ud800completed",
    "Review\udfffcompleted",
  ]) {
    const response = await call(
      `/admin/incidents/${report.incident_id}/security-resolution`,
      "admin",
      {
        expected_version: 2,
        public_note,
      },
    );
    expect(response.status).toBe(400);
    expect((await state(e.id)).status).toBe("in_review");
    expect(await notices(e.id)).toHaveLength(before.length);
  }
  const public_note = "Review completed. Please check your sign-ins. 😀";
  const response = await call(
    `/admin/incidents/${report.incident_id}/security-resolution`,
    "admin",
    {
      expected_version: 2,
      public_note,
    },
  );
  expect(response.status).toBe(200);
  expect((await state(e.id)).public_note).toBe(public_note);
});
