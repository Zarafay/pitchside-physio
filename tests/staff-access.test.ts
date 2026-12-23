import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { verifyFixtureTotp } from "./helpers/totp.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { inventoryAdminRoutes } from "../scripts/admin-route-inventory.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { auditStaffRead } from "../apps/api/src/staff-read-audit.ts";
import { currentAdmin } from "../apps/api/src/support-cases.ts";
import { submitContact } from "../apps/api/src/public-contact.ts";
import {
  requestGuestChallenge,
  verifyGuestChallenge,
  guestVerificationCode,
} from "../apps/api/src/guest-support-access.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { rateLimitKey } from "../apps/api/src/rate-limit.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
let f: RefundFixture;
const runtime = runtimePool(),
  refs: string[] = [];
const guestRefs: string[] = [],
  guestBudgets: string[] = [];
async function call(
  path: string,
  who = "admin",
  body?: any,
  method = body ? "POST" : "GET",
) {
  const r = await fetch("http://127.0.0.1:4100/api" + path, {
    method,
    headers: {
      authorization: "Bearer " + f.people[who].token,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
const state = async () =>
  (await call("/v1/admin/staff/" + f.people.requester.id)).data;
async function setAccess(permissions: string[]) {
  const s = await state();
  return call("/v1/admin/staff/" + f.people.requester.id, "admin", {
    expected_revision: s.revision,
    permissions,
    reason: permissions.length ? "role_assignment" : "access_removed",
  });
}
async function ensureAccess(permissions: string[]) {
  const s = await state();
  return JSON.stringify(s.permissions) === JSON.stringify(permissions)
    ? { status: 200, data: s }
    : setAccess(permissions);
}
async function notice() {
  return one(
    pool,
    `select e.* from private.outbox e join private.staff_access_changes c on c.id=e.resource_id where c.user_id=$1 order by c.revision desc limit 1`,
    [f.people.requester.id],
  );
}
beforeAll(async () => {
  f = await createRefundFixture();
  f.people.staffPassword = { ...f.people.requester };
  const client = createAuthClient();
  const staffLogin = await client.auth.signInWithPassword({
    email: f.people.requester.email,
    password: localDemoPassword(),
  });
  f.people.staffPassword.token = staffLogin.data.session!.access_token;
  const m = await client.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Staff test",
  });
  expect(m.error).toBeNull();
  const session = await verifyFixtureTotp(
    client.auth.mfa,
    m.data!.id,
    m.data!.totp.secret,
  );
  f.people.requester.token = session.access_token;
});
afterAll(async () => {
  if (f) {
    const captures = new Set<string>();
    const guestDeliveries = await rows(
      pool,
      `select d.smtp_message_id,d.smtp_recipient,d.smtp_content_hash from private.guest_support_deliveries d where case_id=any($1::uuid[]) union all select q.smtp_message_id,c.email,q.smtp_content_hash from private.guest_support_challenges q join private.support_contacts c on c.id=q.contact_id where c.id=any($1::uuid[])`,
      [guestRefs],
    );
    for (const d of guestDeliveries) {
      if (!d.smtp_message_id) continue;
      const found = await findLocalCapture(d);
      if (found.outcome === "matched") captures.add(found.capture_id);
    }
    refs.push(
      ...guestRefs,
      ...(
        await rows(
          pool,
          "select id from private.guest_support_messages where case_id=any($1::uuid[])",
          [guestRefs],
        )
      ).map((x) => x.id),
    );
    await pool.query(
      "delete from private.support_contacts where id=any($1::uuid[])",
      [guestRefs],
    );
    await pool.query(
      "delete from private.rate_limit_buckets where key_hash=any($1::text[])",
      [guestBudgets],
    );
    await deleteLocalCaptures(captures);
    refs.push(
      ...(
        await rows(
          pool,
          "select distinct c.id from public.conversations c join public.conversation_members m on m.conversation_id=c.id where c.kind='support' and m.user_id=any($1::uuid[])",
          [
            [
              f.people.requester.id,
              f.people.practitioner.id,
              f.people.admin.id,
            ],
          ],
        )
      ).map((x) => x.id),
    );
    refs.push(
      ...(
        await rows(
          pool,
          "select id from private.staff_access_changes where user_id=$1",
          [f.people.requester.id],
        )
      ).map((x) => x.id),
    );
    await pool.query(
      "delete from private.staff_access_changes where user_id=$1",
      [f.people.requester.id],
    );
    await pool.query("delete from private.staff_access where user_id=$1", [
      f.people.requester.id,
    ]);
    await pool.query(
      "delete from public.messages where conversation_id=any($1::uuid[])",
      [refs],
    );
    await pool.query(
      "delete from public.conversations where id=any($1::uuid[])",
      [refs],
    );
    await cleanupRefundFixture(f, { resources: refs });
  }
  await runtime.end();
  await pool.end();
}, 30000);
it("grants support without full admin, requires MFA, records exact notifications and rejects stale/self/unsupported grants", async () => {
  const path = "/v1/admin/staff/" + f.people.requester.id;
  expect(
    (
      await call(path, "password", {
        expected_revision: 0,
        permissions: ["support"],
        reason: "role_assignment",
      })
    ).status,
  ).toBe(403);
  const granted = await setAccess(["support"]);
  expect(granted.status).toBe(200);
  expect(granted.data.permissions).toEqual(["support"]);
  expect(
    (
      await one(pool, "select is_admin from public.profiles where id=$1", [
        f.people.requester.id,
      ])
    ).is_admin,
  ).toBe(false);
  expect((await call("/v1/me", "staffPassword")).data.admin_mfa_required).toBe(
    true,
  );
  expect((await call("/auth/mfa", "staffPassword")).status).toBe(200);
  expect((await call("/v1/support-cases", "staffPassword")).status).toBe(403);
  const me = await call("/v1/me", "requester");
  expect(me.status).toBe(200);
  expect(me.data.staff_permissions).toEqual(["support"]);
  expect(me.data.is_admin).toBe(false);
  expect(
    (
      await call(path, "admin", {
        expected_revision: 0,
        permissions: [],
        reason: "access_removed",
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call(path, "admin", {
        expected_revision: 1,
        permissions: ["moderation"],
        reason: "role_assignment",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call("/v1/admin/staff/" + f.people.admin.id, "admin", {
        expected_revision: 0,
        permissions: ["support"],
        reason: "role_assignment",
      })
    ).status,
  ).toBe(409);
  const e = await notice(),
    cap = await waitForNotificationCapture(e.id, f.people.requester.id);
  expect(cap.delivery.body).toContain("Staff workspace access has changed");
  expect(cap.delivery.href).toBe("/settings");
  const mail = await fetch(
    "http://127.0.0.1:55424/api/v1/message/" + cap.captureId,
  ).then((r) => r.json());
  expect(mail.Subject).toBe("Staff workspace access changed");
  const ownArchive = JSON.parse(
    (await buildAccountExport(runtime, f.people.requester.id)).payload,
  ).sections;
  expect(ownArchive.staff_access[0].permissions).toEqual(["support"]);
  expect(ownArchive.staff_access_changes).toHaveLength(1);
  expect(ownArchive.staff_access_changes[0].performed_by_you).toBe(false);
  const authorArchive = JSON.parse(
    (await buildAccountExport(runtime, f.people.admin.id)).payload,
  ).sections;
  expect(authorArchive.staff_access_changes[0].performed_by_you).toBe(true);
  for (const data of [
    ownArchive.staff_access_changes,
    authorArchive.staff_access_changes,
  ]) {
    const raw = JSON.stringify(data);
    expect(raw).not.toContain(f.people.admin.id);
    expect(raw).not.toContain(f.people.requester.id);
    expect(raw).not.toContain(f.people.admin.email);
  }
  const unrelated = JSON.parse(
    (await buildAccountExport(runtime, f.people.practitioner.id)).payload,
  ).sections;
  expect(unrelated.staff_access_changes).toEqual([]);
  // The same upgraded Auth session has both an old signed AAL1 token and a
  // verified AAL2 token. Direct REST must inspect the JWT as well as the session.
  const direct = async (token: string) => {
    const r = await fetch(
      process.env.SUPABASE_URL +
        "/rest/v1/notifications?event_id=eq." +
        e.id +
        "&select=id",
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          authorization: "Bearer " + token,
        },
      },
    );
    expect(r.status).toBe(200);
    return r.json();
  };
  expect(await direct(f.people.requester.token)).toHaveLength(1);
  expect(await direct(f.people.staffPassword.token)).toEqual([]);
});
it("lets support manage account enquiries, then revokes chat, case, notice and direct notification access immediately", async () => {
  expect((await ensureAccess([])).status).toBe(200);
  const created = await call("/v1/support", "practitioner", {
    body: "Synthetic question for the support team.",
    request_id: randomUUID(),
  });
  expect(created.status).toBe(200);
  const id = created.data.case_id;
  refs.push(created.data.id);
  expect((await ensureAccess(["support"])).status).toBe(200);
  const c = await call("/v1/support-cases/" + id, "requester");
  expect(c.status).toBe(200);
  expect(c.data.can_manage).toBe(true);
  expect(c.data.can_open_conversation).toBe(false);
  expect(
    (
      await call(
        "/v1/conversations/" + created.data.id + "/messages",
        "requester",
      )
    ).status,
  ).toBe(404);
  const assigned = await call("/v1/admin/support-cases/" + id, "requester", {
    action: "assign",
    expected_version: c.data.version,
    assigned_to: f.people.requester.id,
    reason: "Synthetic support assignment for permission testing.",
  });
  expect(assigned.status).toBe(200);
  expect(assigned.data.case.can_open_conversation).toBe(true);
  expect(
    (
      await call(
        "/v1/conversations/" + created.data.id + "/messages",
        "requester",
      )
    ).status,
  ).toBe(200);
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='support.case_assigned' order by created_at desc limit 1",
    [id],
  );
  await waitForNotificationCapture(e.id, f.people.requester.id);
  expect(
    (await call("/v1/support-cases/" + id + "/history", "requester")).status,
  ).toBe(200);
  const receipts = await rows(
    pool,
    "select detail from private.audit where actor_id=$1 and resource_id=$2 and event='staff.protected_read' order by created_at",
    [f.people.requester.id, id],
  );
  expect(receipts.map((x) => x.detail.scope)).toEqual([
    "support_case",
    "support_history",
  ]);
  expect(
    receipts.every(
      (x) =>
        Object.keys(x.detail).sort().join(",") === "outcome,permission,scope" &&
        x.detail.outcome === "allowed",
    ),
  ).toBe(true);
  const rest = async () => {
    const r = await fetch(
      process.env.SUPABASE_URL +
        "/rest/v1/notifications?event_id=eq." +
        e.id +
        "&select=id",
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          authorization: "Bearer " + f.people.requester.token,
        },
      },
    );
    expect(r.status).toBe(200);
    return r.json();
  };
  expect(await rest()).toHaveLength(1);
  expect((await setAccess([])).status).toBe(200);
  expect((await call("/v1/support-cases/" + id, "requester")).status).toBe(404);
  expect(
    (await call("/v1/support-cases/" + id + "/history", "requester")).status,
  ).toBe(404);
  expect(
    (
      await call(
        "/v1/conversations/" + created.data.id + "/messages",
        "requester",
      )
    ).status,
  ).toBe(404);
  expect(await rest()).toEqual([]);
  const claims = JSON.parse(
    Buffer.from(f.people.requester.token.split(".")[1], "base64url").toString(),
  );
  await expect(
    auditStaffRead(
      {
        ...f.people.requester,
        mfa_verified: true,
        staff_permissions: ["support"],
      },
      claims.session_id,
      "support_case",
      id,
      "support",
    ),
  ).rejects.toMatchObject({ status: 403 });
  expect(
    (
      await rows(
        pool,
        "select id from private.audit where actor_id=$1 and resource_id=$2 and event='staff.protected_read'",
        [f.people.requester.id, id],
      )
    ).length,
  ).toBe(receipts.length);
  const removed = await notice();
  await waitForNotificationCapture(removed.id, f.people.requester.id);
  expect(
    (
      await one(
        runtime,
        "select private.can_read_staff_access_notice($1,$2) allowed",
        [removed.id, f.people.requester.id],
      )
    ).allowed,
  ).toBe(true);
});
it("serializes competing grants and requires live MFA even for direct database reads", async () => {
  expect((await ensureAccess([])).status).toBe(200);
  const before = await state();
  const command = {
    expected_revision: before.revision,
    permissions: ["support"],
    reason: "role_assignment",
  };
  const outcomes = await Promise.all([
    call("/v1/admin/staff/" + f.people.requester.id, "admin", command),
    call("/v1/admin/staff/" + f.people.requester.id, "admin", command),
  ]);
  expect(outcomes.map((x) => x.status).sort()).toEqual([200, 409]);
  expect((await state()).revision).toBe(before.revision + 1);
  const e = await notice();
  await waitForNotificationCapture(e.id, f.people.requester.id);
  const direct = async () => {
    const r = await fetch(
      process.env.SUPABASE_URL +
        "/rest/v1/notifications?event_id=eq." +
        e.id +
        "&select=id",
      {
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY!,
          authorization: "Bearer " + f.people.requester.token,
        },
      },
    );
    expect(r.status).toBe(200);
    return r.json();
  };
  expect(await direct()).toHaveLength(1);
  const claims = JSON.parse(
    Buffer.from(f.people.requester.token.split(".")[1], "base64url").toString(),
  );
  await pool.query("update auth.sessions set aal='aal1' where id=$1", [
    claims.session_id,
  ]);
  try {
    expect(await direct()).toEqual([]);
    expect((await call("/v1/support-cases", "requester")).status).toBe(403);
  } finally {
    await pool.query("update auth.sessions set aal='aal2' where id=$1", [
      claims.session_id,
    ]);
  }
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.requester.id],
  );
  try {
    expect(await direct()).toEqual([]);
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
  await expect(
    currentAdmin(runtime, {
      ...f.people.requester,
      mfa_verified: true,
      staff_permissions: ["support"],
    }),
  ).rejects.toMatchObject({ status: 403 });
});
// A real shared-IP budget reset can take 61 seconds before the route sweep.
it("denies support every full-admin route including finance, verification, operations and staff assignment", async () => {
  expect((await ensureAccess(["support"])).status).toBe(200);
  const allowed = new Set([
    "GET /api/v1/admin/support-assignees",
    "POST /api/v1/admin/support-cases/:id",
    "GET /api/v1/admin/support-cases/:id/guest-messages",
    "POST /api/v1/admin/support-cases/:id/guest-messages",
  ]);
  const routes = inventoryAdminRoutes().filter(
    (x) => !allowed.has(x.method + " " + x.path),
  );
  expect(routes.length).toBeGreaterThanOrEqual(51);
  await waitForSharedIPBudget({ api: routes.length + 5, auth: 0, mfa: 0 });
  for (const route of routes) {
    const path = route.path
      .replace(/^\/api/, "")
      .replace(/:([A-Za-z_]+)/g, (_, p) =>
        p === "queue" ? "payments" : randomUUID(),
      );
    const r = await call(
      path,
      "requester",
      route.method === "GET" ? undefined : {},
      route.method,
    );
    expect(r.status, route.method + " " + route.path).toBe(403);
  }
  const assignees = await call("/v1/admin/support-assignees", "requester");
  expect(assignees.status).toBe(200);
  expect(
    assignees.data.items.some((x: any) => x.id === f.people.requester.id),
  ).toBe(true);
}, 70000);
it("lets delegated support reply to verified guests and revokes the reply and notification paths together", async () => {
  expect((await ensureAccess(["support"])).status).toBe(200);
  const email = `staff-guest-${randomUUID()}@example.test`,
    ip = randomUUID();
  for (const [scope, value] of [
    ["contact:ip:v1", ip],
    ["contact:email:v1", email],
    ["guest-support:request-ip:v1", ip],
    ["guest-support:request-email:v1", email],
    ["guest-support:verify-ip:v1", ip],
  ])
    guestBudgets.push(
      rateLimitKey(process.env.RATE_LIMIT_SECRET!, scope, value),
    );
  const c = await submitContact(
    {
      request_id: randomUUID(),
      name: "Synthetic staff guest",
      email,
      topic: "other",
      message: "PRIVATE synthetic guest enquiry for staff access.",
      consent: true,
    },
    ip,
  );
  guestRefs.push(c.reference);
  const proof = await requestGuestChallenge(
    { reference: c.reference, email, request_id: randomUUID(), consent: true },
    ip,
  );
  await verifyGuestChallenge(
    {
      challenge_id: proof.challenge_id,
      code: guestVerificationCode(proof.challenge_id),
      session_secret: randomBytes(32).toString("hex"),
    },
    ip,
  );
  const info = await call("/v1/support-cases/" + c.reference, "requester");
  expect(info.status).toBe(200);
  const path = "/v1/admin/support-cases/" + c.reference + "/guest-messages";
  const reply = await call(path, "requester", {
    expected_version: info.data.version,
    request_id: randomUUID(),
    body: "PRIVATE synthetic reply from delegated support.",
  });
  expect(reply.status).toBe(200);
  const list = await call(path, "requester");
  expect(list.status).toBe(200);
  expect(list.data.items.some((m: any) => m.id === reply.data.id)).toBe(true);
  const event = await one(
    pool,
    "select * from private.outbox where resource_id=$1",
    [reply.data.id],
  );
  expect(event.recipient_ids).toContain(f.people.requester.id);
  const capture = await waitForNotificationCapture(
    event.id,
    f.people.requester.id,
  );
  expect(capture.delivery.body).not.toContain("PRIVATE");
  expect((await setAccess([])).status).toBe(200);
  expect((await call(path, "requester")).status).toBe(403);
  expect(
    (
      await call(path, "requester", {
        expected_version: info.data.version,
        request_id: randomUUID(),
        body: "Should never be accepted after removal.",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await one(
        runtime,
        "select private.can_read_guest_support_notice($1,$2) allowed",
        [event.id, f.people.requester.id],
      )
    ).allowed,
  ).toBe(false);
});
it("keeps permission state immutable to runtime SQL and rolls back grants with their notification", async () => {
  expect((await ensureAccess(["support"])).status).toBe(200);
  await expect(
    runtime.query(
      "update private.staff_access set permissions='{}' where user_id=$1",
      [f.people.requester.id],
    ),
  ).rejects.toThrow(/permission/);
  await expect(
    runtime.query("delete from private.staff_access_changes where user_id=$1", [
      f.people.requester.id,
    ]),
  ).rejects.toThrow(/permission/);
  const s = await state();
  await expect(
    runtime.query(
      "select private.change_staff_access($1,$2,$3,$4,'{}','access_removed')",
      [f.people.requester.id, f.people.admin.id, randomUUID(), s.revision],
    ),
  ).rejects.toThrow(/Current administrator session required/);
  await pool.query(
    "alter table private.outbox add constraint test_staff_atomic check(event_type<>'staff.access_changed') not valid",
  );
  try {
    expect((await setAccess([])).status).toBe(409);
    expect((await state()).permissions).toEqual(["support"]);
  } finally {
    await pool.query(
      "alter table private.outbox drop constraint test_staff_atomic",
    );
  }
  expect((await setAccess([])).status).toBe(200);
});
