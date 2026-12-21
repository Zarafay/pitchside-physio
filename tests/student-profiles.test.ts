import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import {
  saveStudentProfile,
  reviewStudentProfile,
  studentProfile,
} from "../apps/api/src/student-profiles.ts";
import { studentNoticeContext } from "../apps/api/src/student-notifications.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { notificationVisibility } from "../apps/api/src/operations-alerts.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import { eligible, profileSummary } from "../apps/api/src/domain.ts";
import { mobileNotificationRoute } from "@pitchside/contracts/notification-route";
let f: RefundFixture, submission: any, ownerReceipt: any, staffReceipt: any;
const runtime = runtimePool();
const fields = {
  institution: "Synthetic University",
  course: "Physiotherapy BSc",
  study_year: 2,
  completed_training: "First aid and supervised skills training.",
  experience_competence:
    "Supervised student placements; not qualified for independent clinical practice.",
};
async function call(
  path = "/me/student-profile",
  body?: any,
  who = "practitioner",
  method = body === undefined ? "GET" : "PATCH",
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(f.people[who]?.token
        ? { authorization: "Bearer " + f.people[who].token }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
const current = async () => (await call()).data;
const payload = (p: any, changes: any = {}) => ({
  ...fields,
  expected_user_id: f.people.practitioner.id,
  expected_revision: p.revision,
  ...changes,
});
const review = async (status = "reviewed", revision?: number, who = "admin") =>
  call(
    `/admin/student-profiles/${f.people.practitioner.id}/review`,
    {
      expected_revision: revision ?? (await current()).revision,
      status,
      note: "Synthetic review note with private information.",
    },
    who,
    "POST",
  );
beforeAll(() => waitForSharedIPBudget({ api: 150, auth: 12, mfa: 5 }), 65000);
beforeAll(async () => {
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set profession='Student Physiotherapist' where id=$1",
    [f.people.practitioner.id],
  );
});
afterAll(async () => {
  if (f) {
    const resources = (
      await rows(
        pool,
        "select id from private.student_profile_history where user_id=$1",
        [f.people.practitioner.id],
      )
    ).map((x) => x.id);
    await cleanupRefundFixture(f, { resources });
  }
  await runtime.end();
  await pool.end();
}, 30000);

it("requires an authenticated student and rejects malformed or switched-account submissions without writes", async () => {
  expect((await call(undefined, undefined, "guest")).status).toBe(401);
  expect((await call(undefined, undefined, "requester")).status).toBe(403);
  const v = await current();
  expect(v).toMatchObject({ revision: 0, status: "not_submitted" });
  for (const changes of [
    { institution: "" },
    { study_year: 0 },
    { study_year: 13 },
    { study_year: 1.5 },
    { completed_training: "x" },
    { experience_competence: "x" },
    { role: "admin" },
  ])
    expect((await call(undefined, payload(v, changes))).status).toBe(400);
  expect(
    (
      await call(
        undefined,
        payload(v, { expected_user_id: f.people.requester.id }),
      )
    ).status,
  ).toBe(409);
  expect((await current()).revision).toBe(0);
});
it("submits private education details and captures generic owner and verifier email receipts", async () => {
  expect((await call(undefined, payload(await current()))).status).toBe(200);
  expect(await current()).toMatchObject({
    ...fields,
    revision: 1,
    status: "pending",
  });
  submission = await one(
    pool,
    "select * from private.outbox where actor_id=$1 and event_type='student_profile.submitted' order by created_at desc limit 1",
    [f.people.practitioner.id],
  );
  expect(submission.recipient_ids).toContain(f.people.admin.id);
  expect(submission.metadata).toEqual({});
  ownerReceipt = (
    await waitForNotificationCapture(submission.id, f.people.practitioner.id)
  ).delivery;
  staffReceipt = (
    await waitForNotificationCapture(submission.id, f.people.admin.id)
  ).delivery;
  expect(ownerReceipt.href).toBe("/profile?section=credentials");
  expect(staffReceipt.href).toContain("view=students");
  expect(ownerReceipt.body + staffReceipt.body).not.toMatch(
    /Synthetic University|Physiotherapy BSc|placements/,
  );
  expect(mobileNotificationRoute(staffReceipt.href)).toBe(
    `/verification?view=students&account=${f.people.practitioner.id}`,
  );
  expect(
    mobileNotificationRoute(
      `/verification?view=students&account=${f.people.practitioner.id}`,
    ),
  ).toBe(`/verification?view=students&account=${f.people.practitioner.id}`);
}, 30000);
it("keeps unchanged saves silent and checks revisions before no-op detection", async () => {
  const p = await current(),
    n = await one(
      pool,
      "select count(*)::int n from private.student_profile_history where user_id=$1",
      [p.user_id],
    );
  expect((await call(undefined, payload(p))).data.unchanged).toBe(true);
  expect(
    (await call(undefined, payload(p, { expected_revision: 0 }))).status,
  ).toBe(409);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.student_profile_history where user_id=$1",
        [p.user_id],
      )
    ).n,
  ).toBe(n.n);
});
it("protects the admin review queue with current permissions and MFA and records protected reads", async () => {
  for (const who of ["guest", "requester", "practitioner", "password"])
    expect((await call("/admin/student-profiles", undefined, who)).status).toBe(
      who === "guest" ? 401 : 403,
    );
  const r = await call(
    "/admin/student-profiles?account=" + f.people.practitioner.id,
    undefined,
    "admin",
  );
  expect(r.status).toBe(200);
  expect(r.data.total).toBe(1);
  expect(r.data.items[0]).toMatchObject({ ...fields, can_review: true });
  expect(
    (await call("/admin/student-profiles?page=10001", undefined, "admin"))
      .status,
  ).toBe(400);
  expect(
    await one(
      pool,
      "select id from private.audit where actor_id=$1 and event='staff.protected_read' and detail->>'scope'='student_verification_queue'",
      [f.people.admin.id],
    ),
  ).toBeTruthy();
  for (const who of ["requester", "practitioner", "password"])
    expect((await review("reviewed", 1, who)).status).toBe(403);
});
it("hides existing staff notices after revocation in API, delivery authorization and database RLS", async () => {
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect(
      (await call("/admin/student-profiles", undefined, "admin")).status,
    ).toBe(403);
    expect(
      await canReceive(runtime, {
        ...staffReceipt,
        event_id: submission.id,
        user_id: f.people.admin.id,
        email: f.people.admin.email,
      }),
    ).toBe(false);
    expect(
      await rows(
        runtime,
        `select n.id from public.notifications n where n.id=$1 and ${notificationVisibility}`,
        [staffReceipt.notification_id],
      ),
    ).toHaveLength(0);
    await transaction(async (db) => {
      await db.query("select set_config('request.jwt.claim.sub',$1,true)", [
        f.people.admin.id,
      ]);
      expect(
        (
          await one(db, "select public.can_read_notification($1) allowed", [
            staffReceipt.notification_id,
          ])
        ).allowed,
      ).toBe(false);
    });
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it("records clarification requests, rejects duplicate decisions and allows unchanged evidence resubmission", async () => {
  const p = await current();
  expect((await review("needs_information", p.revision)).data).toMatchObject({
    status: "needs_information",
    revision: 2,
  });
  expect((await review("reviewed", p.revision)).status).toBe(409);
  const event = await one(
    pool,
    "select * from private.outbox where actor_id=$1 and event_type='student_profile.more_information' order by created_at desc limit 1",
    [f.people.admin.id],
  );
  const receipt = await waitForNotificationCapture(event.id, p.user_id);
  expect(receipt.delivery.body).not.toContain("Synthetic review note");
  expect(event.recipient_ids).toEqual([p.user_id]);
  expect((await call(undefined, payload(await current()))).data).toMatchObject({
    revision: 3,
    status: "pending",
    review_note: "",
    reviewed_by: null,
  });
  expect(
    await canReceive(runtime, {
      ...ownerReceipt,
      event_id: submission.id,
      user_id: p.user_id,
      email: f.people.practitioner.email,
    }),
  ).toBe(false);
  expect(
    await rows(
      runtime,
      `select n.id from public.notifications n where n.id=$1 and ${notificationVisibility}`,
      [ownerReceipt.notification_id],
    ),
  ).toHaveLength(1);
}, 20000);
it("serializes simultaneous edit and review so a stale decision never overwrites changed information", async () => {
  const v = await current();
  const result = await Promise.all([
    call(undefined, payload(v, { course: "Updated Physiotherapy BSc" })),
    review("reviewed", v.revision),
  ]);
  expect(result.map((x) => x.status).sort()).toEqual([200, 409]);
  let p = await current();
  if (p.status !== "pending") {
    expect(
      (
        await call(
          undefined,
          payload(p, { course: "Updated Physiotherapy BSc" }),
        )
      ).status,
    ).toBe(200);
    p = await current();
  }
  expect(p.status).toBe("pending");
  expect(p.course).toBe("Updated Physiotherapy BSc");
});
it("reviews information without granting independent work eligibility and resets review on later changes", async () => {
  expect((await review()).data.status).toBe("reviewed");
  const p = await current(),
    person = await one(pool, "select * from public.profiles where id=$1", [
      p.user_id,
    ]);
  expect(
    await eligible(runtime, person, {
      arrival_at: "2030-01-01T10:00:00Z",
      ends_at: "2030-01-01T12:00:00Z",
      profession: "Any eligible practitioner",
    }),
  ).toBe(false);
  const event = await one(
    pool,
    "select * from private.outbox where actor_id=$1 and event_type='student_profile.reviewed' order by created_at desc limit 1",
    [f.people.admin.id],
  );
  const receipt = await waitForNotificationCapture(event.id, p.user_id);
  expect(receipt.delivery.body).toContain("does not approve independent");
  expect(
    (
      await call(
        undefined,
        payload(p, { institution: "Updated Synthetic University" }),
      )
    ).data,
  ).toMatchObject({ status: "pending", review_note: "", reviewed_by: null });
}, 20000);
it("denies self-review and invalid review sessions at the transactional boundary", async () => {
  const p = await current(),
    client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("update public.profiles set is_admin=true where id=$1", [
      p.user_id,
    ]);
    await expect(
      reviewStudentProfile(client, p.user_id, p.user_id, {
        expected_revision: p.revision,
        status: "reviewed",
        note: "Synthetic self review attempt",
      }),
    ).rejects.toThrow("Another verifier");
    await expect(
      reviewStudentProfile(
        client,
        p.user_id,
        f.people.admin.id,
        {
          expected_revision: p.revision,
          status: "reviewed",
          note: "Synthetic session review attempt",
        },
        "00000000-0000-4000-8000-000000000000",
      ),
    ).rejects.toThrow("Staff verification");
  } finally {
    await client.query("rollback");
    client.release();
  }
});
it("exports student history only to its owner and keeps education out of public profile summaries", async () => {
  const p = await current(),
    archive = JSON.parse(
      (await buildAccountExport(runtime, p.user_id)).payload,
    ),
    other = JSON.parse(
      (await buildAccountExport(runtime, f.people.requester.id)).payload,
    );
  expect(archive.sections.student_profile[0].institution).toBe(p.institution);
  expect(archive.sections.student_profile_history.length).toBe(p.revision);
  expect(other.sections.student_profile).toEqual([]);
  expect(other.sections.student_profile_history).toEqual([]);
  expect(
    JSON.stringify(await profileSummary(runtime, p.user_id, false)),
  ).not.toContain(p.institution);
});
it("denies direct authenticated access and rolls back the entire submission if the outbox fails", async () => {
  for (const role of ["anon", "authenticated"]) {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query(`set local role ${role}`);
      await expect(
        c.query("select * from private.student_profiles"),
      ).rejects.toThrow();
    } finally {
      await c.query("rollback");
      c.release();
    }
  }
  const p = await current(),
    c = await runtime.connect();
  try {
    await c.query("begin");
    const db = {
      query: async (sql: any, args?: any) => {
        if (String(sql).startsWith("insert into private.outbox"))
          throw Error("Synthetic event failure");
        return c.query(sql, args);
      },
    } as any;
    await expect(
      saveStudentProfile(
        db,
        p.user_id,
        payload(p, { course: "Another course" }),
      ),
    ).rejects.toThrow("Synthetic event failure");
  } finally {
    await c.query("rollback");
    c.release();
  }
  expect(await current()).toEqual(p);
});
it("erases private education and history at closure and rejects subsequent writes", async () => {
  const p = await current(),
    c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(
      "update public.profiles set account_state='closed' where id=$1",
      [p.user_id],
    );
    expect((await studentProfile(c, p.user_id)).revision).toBe(0);
    expect(
      await rows(
        c,
        "select id from private.student_profile_history where user_id=$1",
        [p.user_id],
      ),
    ).toHaveLength(0);
    await expect(
      saveStudentProfile(c, p.user_id, payload({ revision: 0 })),
    ).rejects.toThrow("active student");
  } finally {
    await c.query("rollback");
    c.release();
  }
});

it("allows an MFA verifier department but denies support and finance staff", async () => {
  const id = f.people.admin.id;
  try {
    await pool.query("update public.profiles set is_admin=false where id=$1", [
      id,
    ]);
    await pool.query(
      "insert into private.staff_access(user_id,permissions) values($1,array['verification'])",
      [id],
    );
    expect(
      (await call("/admin/student-profiles", undefined, "admin")).status,
    ).toBe(200);
    const h = await one(
      pool,
      "select id from private.student_profile_history where user_id=$1 order by revision desc limit 1",
      [f.people.practitioner.id],
    );
    const event = await one(
      pool,
      "select * from private.outbox where resource_id=$1",
      [h.id],
    );
    expect((await studentNoticeContext(runtime, event, id))?.href).toBe(
      `/verification?view=students&account=${f.people.practitioner.id}`,
    );
    expect((await review("needs_information")).status).toBe(200);
    for (const permission of ["support", "finance"]) {
      await pool.query(
        "update private.staff_access set permissions=array[$2::text] where user_id=$1",
        [id, permission],
      );
      expect(
        (await call("/admin/student-profiles", undefined, "admin")).status,
      ).toBe(403);
      expect((await review()).status).toBe(403);
    }
    const snapshot = await one(
      pool,
      "select document from private.student_profile_history where user_id=$1 order by revision desc limit 1",
      [f.people.practitioner.id],
    );
    expect(snapshot.document).not.toHaveProperty("reviewed_by");
    expect(snapshot.document).not.toHaveProperty("user_id");
  } finally {
    await pool.query("delete from private.staff_access where user_id=$1", [id]);
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      id,
    ]);
  }
});
