import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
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
import { hashDocument } from "../apps/api/src/document-quarantine.ts";
import { admins, emit, canReceive } from "../apps/api/src/events.ts";
import { verificationActor } from "../apps/api/src/verification-access.ts";
import { auditStaffRead } from "../apps/api/src/staff-read-audit.ts";
import { changedStaffPermissions } from "../packages/contracts/src/use-staff-access.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
let f: RefundFixture;
const registrationUsers: string[] = [];
const runtime = runtimePool(),
  credentials: string[] = [],
  paths: string[] = [];
async function call(
  path: string,
  who = "requester",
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
async function grant(permissions: string[]) {
  const path = "/v1/admin/staff/" + f.people.requester.id;
  const state = (await call(path, "admin")).data;
  if (
    JSON.stringify([...permissions].sort()) ===
    JSON.stringify(state.permissions)
  )
    return;
  expect(
    (
      await call(path, "admin", {
        expected_revision: state.revision,
        permissions,
        reason: permissions.length ? "role_change" : "access_removed",
      })
    ).status,
  ).toBe(200);
}
async function credential(owner = f.people.practitioner.id) {
  const c = (await one(
    pool,
    "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,'qualification',$2,'pending','2035-01-01') returning *",
    [owner, "Verification staff QA " + randomUUID()],
  ))!;
  credentials.push(c.id);
  return c;
}
async function direct(eventId: string, who = "requester") {
  const r = await fetch(
    process.env.SUPABASE_URL +
      "/rest/v1/notifications?event_id=eq." +
      eventId +
      "&select=id",
    {
      headers: {
        apikey: process.env.SUPABASE_ANON_KEY!,
        authorization: "Bearer " + f.people[who].token,
      },
    },
  );
  expect(r.status).toBe(200);
  return r.json();
}
beforeAll(async () => {
  f = await createRefundFixture();
  const client = createAuthClient();
  const login = await client.auth.signInWithPassword({
    email: f.people.requester.email,
    password: localDemoPassword(),
  });
  f.people.aal1 = {
    ...f.people.requester,
    token: login.data.session!.access_token,
  };
  const factor = await client.auth.mfa.enroll({
    factorType: "totp",
    friendlyName: "Verification QA",
  });
  expect(factor.error).toBeNull();
  f.people.requester.token = (
    await verifyFixtureTotp(
      client.auth.mfa,
      factor.data!.id,
      factor.data!.totp.secret,
    )
  ).access_token;
});
afterAll(async () => {
  if (f) {
    const changes = await rows(
      pool,
      "select id from private.staff_access_changes where user_id=$1",
      [f.people.requester.id],
    );
    await pool.query(
      "delete from private.staff_access_changes where user_id=$1",
      [f.people.requester.id],
    );
    await pool.query("delete from private.staff_access where user_id=$1", [
      f.people.requester.id,
    ]);
    await pool.query(
      "delete from private.credential_information where credential_id=any($1::uuid[])",
      [credentials],
    );
    await pool.query(
      "delete from private.document_scans where credential_id=any($1::uuid[])",
      [credentials],
    );
    await pool.query(
      "delete from public.credentials where id=any($1::uuid[])",
      [credentials],
    );
    if (paths.length)
      expect(
        (await authAdmin.storage.from("credentials").remove(paths)).error,
      ).toBeNull();
    await cleanupRefundFixture(f, {
      users: registrationUsers,
      resources: [...credentials, ...changes.map((x) => x.id)],
    });
  }
  await runtime.end();
  await pool.end();
});
it("requires MFA and grants only the verification queue, preserving independent support access", async () => {
  await grant(["verification"]);
  expect((await call("/v1/admin/credentials", "aal1")).status).toBe(403);
  const me = await call("/v1/me");
  expect(me.data.is_admin).toBe(false);
  expect(me.data.staff_permissions).toEqual(["verification"]);
  expect((await call("/v1/admin/credentials")).status).toBe(200);
  expect((await call("/v1/admin/student-profiles")).status).toBe(200);
  expect((await call("/v1/admin/student-profiles", "aal1")).status).toBe(403);
  const both = changedStaffPermissions(["verification"], "support", true);
  expect(both).toEqual(["support", "verification"]);
  await grant(both);
  expect((await call("/v1/admin/support-assignees")).status).toBe(200);
  await grant(changedStaffPermissions(both, "support", false));
  expect((await call("/v1/admin/support-assignees")).status).toBe(403);
  const routes = inventoryAdminRoutes().filter(
    (x) =>
      !x.path.startsWith("/api/v1/admin/credentials") &&
      !x.path.startsWith("/api/v1/admin/student-profiles"),
  );
  expect(routes.length).toBeGreaterThanOrEqual(50);
  await waitForSharedIPBudget({ api: routes.length + 5, auth: 0, mfa: 0 });
  for (const route of routes) {
    const path = route.path
      .replace(/^\/api/, "")
      .replace(/:([A-Za-z_]+)/g, (_, p) =>
        p === "queue" ? "payments" : randomUUID(),
      );
    expect(
      (
        await call(
          path,
          "requester",
          route.method === "GET" ? undefined : {},
          route.method,
        )
      ).status,
      route.method + " " + route.path,
    ).toBe(403);
  }
  // This route matrix deliberately waits up to 61s for retained IP budgets.
}, 70000);
it("reviews evidence through information, response, history and approval while preventing self-review", async () => {
  await grant(["verification"]);
  const c = await credential();
  const queue = await call(
    "/v1/admin/credentials?filter=all&account=" + f.people.practitioner.id,
  );
  expect(queue.data.items.some((x: any) => x.id === c.id && x.can_review)).toBe(
    true,
  );
  expect(
    (
      await call(
        "/v1/admin/credentials?filter=all&account=" + f.people.requester.id,
      )
    ).data.items,
  ).toEqual([]);
  const question = "Please clarify the issuer and the qualification validity.";
  const ask = await call(
    `/v1/admin/credentials/${c.id}/information`,
    "requester",
    { version: c.review_version, question },
  );
  expect(ask.status).toBe(200);
  expect(
    (await call(`/v1/credentials/${c.id}/information`)).data.items[0].question,
  ).toBe(question);
  expect(
    (
      await call(
        `/v1/credentials/${c.id}/information/${ask.data.id}/respond`,
        "practitioner",
        {
          response: "Synthetic accredited issuer; valid through 2035.",
          replacement_id: null,
        },
      )
    ).status,
  ).toBe(200);
  const version = (await one(
    pool,
    "select review_version from public.credentials where id=$1",
    [c.id],
  ))!.review_version;
  expect(
    (
      await call(`/v1/admin/credentials/${c.id}`, "requester", {
        version,
        status: "approved",
        note: "Issuer and dates verified against synthetic evidence.",
      })
    ).status,
  ).toBe(200);
  expect(
    await one(
      pool,
      "select status,reviewed_by from public.credentials where id=$1",
      [c.id],
    ),
  ).toMatchObject({ status: "approved", reviewed_by: f.people.requester.id });
  const self = await credential(f.people.requester.id);
  expect(
    (
      await call(`/v1/admin/credentials/${self.id}`, "requester", {
        status: "approved",
        version: self.review_version,
        note: "Attempt own approval",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await call(`/v1/admin/credentials/${self.id}/information`, "requester", {
        version: self.review_version,
        question,
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await call(
        "/v1/admin/credentials?filter=all&account=" + f.people.requester.id,
      )
    ).data.items[0].can_review,
  ).toBe(false);
  const receipts = await rows(
    pool,
    "select detail from private.audit where actor_id=$1 and event='staff.protected_read'",
    [f.people.requester.id],
  );
  expect(receipts.some((x) => x.detail.scope === "credential_history")).toBe(
    true,
  );
  expect(JSON.stringify(receipts)).not.toContain(question);
});
it("downloads only safe evidence and revokes file, history, queue and notification access", async () => {
  await grant(["verification"]);
  const c = await credential();
  const bytes = Buffer.from(
    "%PDF-1.4\nSynthetic private verification evidence\n%%EOF",
  );
  const path = f.people.practitioner.id + "/" + randomUUID();
  paths.push(path);
  expect(
    (
      await authAdmin.storage
        .from("credentials")
        .upload(path, bytes, { contentType: "application/pdf" })
    ).error,
  ).toBeNull();
  await pool.query(
    "update public.credentials set storage_path=$2 where id=$1",
    [c.id, path],
  );
  await pool.query(
    "insert into private.document_scans(credential_id,storage_path,sha256,size_bytes,mime,status) values($1,$2,$3,$4,'application/pdf','clean')",
    [c.id, path, hashDocument(bytes), bytes.length],
  );
  const download = () =>
    fetch(`http://127.0.0.1:4100/api/v1/credentials/${c.id}/document`, {
      headers: { authorization: "Bearer " + f.people.requester.token },
    });
  const r = await download();
  expect(r.status).toBe(200);
  expect(Buffer.from(await r.arrayBuffer())).toEqual(bytes);
  await transaction((db) =>
    emit(
      db,
      "verification.submitted",
      "credential",
      c.id,
      f.people.practitioner.id,
      [f.people.practitioner.id, f.people.requester.id],
    ),
  );
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='verification.submitted'",
    [c.id],
  );
  const capture = await waitForNotificationCapture(e.id, f.people.requester.id);
  expect(capture.delivery.href).toBe("/verification?filter=all");
  const deliveryContext = {
    event_id: e.id,
    user_id: f.people.requester.id,
    email: f.people.requester.email,
    account_state: "active",
  };
  expect(await canReceive(runtime, deliveryContext)).toBe(true);
  expect(await direct(e.id)).toHaveLength(1);
  expect(await direct(e.id, "aal1")).toEqual([]);
  await grant(["support"]);
  expect((await download()).status).toBe(404);
  expect((await call(`/v1/credentials/${c.id}/information`)).status).toBe(404);
  expect((await call("/v1/admin/credentials")).status).toBe(403);
  expect(await direct(e.id)).toEqual([]);
  expect(
    (await call("/v1/notifications")).data.some(
      (n: any) => n.event_id === e.id,
    ),
  ).toBe(false);
  expect(await canReceive(runtime, deliveryContext)).toBe(false);
  const session = JSON.parse(
    Buffer.from(f.people.requester.token.split(".")[1], "base64url").toString(),
  ).session_id;
  await expect(
    auditStaffRead(
      { ...f.people.requester, mfa_verified: true },
      session,
      "credential_document",
      c.id,
      "verification",
    ),
  ).rejects.toMatchObject({ status: 403 });
  await grant(["verification"]);
  await pool.query(
    "update private.document_scans set status='blocked' where credential_id=$1",
    [c.id],
  );
  expect((await download()).status).toBe(409);
  expect(
    (
      await call(`/v1/admin/credentials/${c.id}/rescan`, "requester", {
        reason: "Attempt to bypass the blocked safety check",
      })
    ).status,
  ).toBe(409);
});
it("checks current grant and Auth session at decision time, with safe notification destinations", async () => {
  await grant(["verification"]);
  const c = await credential();
  const session = JSON.parse(
    Buffer.from(f.people.requester.token.split(".")[1], "base64url").toString(),
  ).session_id;
  await grant([]);
  await expect(
    transaction((db) =>
      verificationActor(db, f.people.requester.id, c.user_id, session),
    ),
  ).rejects.toMatchObject({ status: 403 });
  await grant(["verification"]);
  await pool.query("update auth.sessions set aal='aal1' where id=$1", [
    session,
  ]);
  try {
    await expect(
      transaction((db) =>
        verificationActor(db, f.people.requester.id, c.user_id, session),
      ),
    ).rejects.toMatchObject({ status: 403 });
  } finally {
    await pool.query("update auth.sessions set aal='aal2' where id=$1", [
      session,
    ]);
  }
  expect(await admins(runtime, "verification")).toContain(
    f.people.requester.id,
  );
  expect(await admins(runtime)).not.toContain(f.people.requester.id);
  expect(await admins(runtime, "support")).not.toContain(f.people.requester.id);
  expect(
    mobileNotificationRoute(`/verification?filter=all&account=${c.user_id}`),
  ).toBe(`/verification?filter=all&account=${c.user_id}`);
  expect(
    mobileNotificationRoute(
      "/verification?account=https://example.com&filter=bad",
    ),
  ).toBe("/verification");
});
it("rejects a decision already waiting on a credential lock when verification access is revoked", async () => {
  await grant(["verification"]);
  const c = await credential();
  const blocker = await pool.connect();
  let pending: ReturnType<typeof call> | undefined;
  try {
    await blocker.query("begin");
    const pid = (await blocker.query("select pg_backend_pid() id")).rows[0].id;
    await blocker.query(
      "select id from public.credentials where id=$1 for update",
      [c.id],
    );
    pending = call(`/v1/admin/credentials/${c.id}`, "requester", {
      status: "approved",
      version: c.review_version,
      note: "Synthetic review waiting for concurrent lock",
    });
    await expect
      .poll(
        async () =>
          !!(await one(
            pool,
            "select 1 from pg_stat_activity where $1::int=any(pg_blocking_pids(pid)) and query like '%select * from public.credentials%'",
            [pid],
          )),
        { timeout: 5000 },
      )
      .toBe(true);
    await grant([]);
    await blocker.query("rollback");
    expect((await pending).status).toBe(403);
    expect(
      (
        await one(pool, "select status from public.credentials where id=$1", [
          c.id,
        ])
      )?.status,
    ).toBe("pending");
  } finally {
    await blocker.query("rollback");
    blocker.release();
    if (pending) await pending;
  }
});
it("sends new practitioner registration notices to verification staff with a restricted evidence destination", async () => {
  await grant(["verification"]);
  const created = await authAdmin.auth.admin.createUser({
    email: `verification-registration-${randomUUID()}@example.test`,
    password: localDemoPassword(),
    email_confirm: true,
    user_metadata: {
      pitchside_onboarding: "v1",
      full_name: "Synthetic registration for verifier",
      county: "Cork",
      profession: "Physiotherapist",
    },
  });
  expect(created.error).toBeNull();
  const id = created.data.user!.id;
  registrationUsers.push(id);
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='account.practitioner_registered'",
    [id],
  );
  expect(e.recipient_ids).toContain(f.people.requester.id);
  const cap = await waitForNotificationCapture(e.id, f.people.requester.id);
  expect(cap.delivery.href).toBe(`/verification?filter=all&account=${id}`);
  expect(await direct(e.id)).toHaveLength(1);
  await grant(["support"]);
  expect(await direct(e.id)).toEqual([]);
  expect(
    (await call("/v1/notifications")).data.some(
      (n: any) => n.event_id === e.id,
    ),
  ).toBe(false);
});
