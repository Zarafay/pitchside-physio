import { cleanupStaffInvitations } from "./helpers/staff-invitation-cleanup.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture;
const ids: string[] = [];
const runtime = runtimePool();
async function call(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function invite(who = "practitioner", extra: any = {}) {
  const id = randomUUID();
  ids.push(id);
  const body = {
    request_id: id,
    email: f.people[who].email,
    permissions: ["support"],
    reason: "Synthetic staff onboarding verification",
    ...extra,
  };
  return { ...(await call("admin/staff-invitations", body)), body };
}
const respond = (
  id: string,
  revision: number,
  action: string,
  who = "practitioner",
) => call(`me/staff-invitations/${id}/${action}`, { revision }, who);
const revoke = (id: string, revision = 1) =>
  call(`admin/staff-invitations/${id}/revoked`, {
    revision,
    reason: "Synthetic invitation test cleanup",
  });
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 130, auth: 4, mfa: 3 });
  f = await createRefundFixture();
}, 65000);
afterAll(async () => {
  if (f) {
    const users = [
      f.people.admin.id,
      f.people.practitioner.id,
      f.people.requester.id,
    ];
    const changes = await rows(
      pool,
      "select id from private.staff_access_changes where user_id=any($1::uuid[])",
      [users],
    );
    await cleanupStaffInvitations(ids);
    await pool.query(
      "delete from private.staff_access_changes where user_id=any($1::uuid[])",
      [users],
    );
    await pool.query(
      "delete from private.staff_access where user_id=any($1::uuid[])",
      [users],
    );
    await cleanupRefundFixture(f, {
      resources: [...ids, ...changes.map((c) => c.id)],
    });
  }
  await runtime.end();
  await pool.end();
}, 30000);
it("requires MFA admin to create/manage and prevents direct client/runtime table mutations", async () => {
  for (const who of ["", "practitioner", "password"]) {
    expect((await call("admin/staff-invitations", undefined, who)).status).toBe(
      who ? 403 : 401,
    );
    expect((await call("admin/staff-invitations", {}, who)).status).toBe(
      who ? 403 : 401,
    );
  }
  for (const role of ["anon", "authenticated", "service_role"])
    expect(
      (
        await one(
          pool,
          "select has_table_privilege($1,'private.staff_invitations','SELECT') allowed",
          [role],
        )
      ).allowed,
    ).toBe(false);
  await expect(
    runtime.query(
      "insert into private.staff_invitations(id,email,inviter_id,permissions,reason) values(gen_random_uuid(),'no@example.test',$1,array['support'],'Unauthorized runtime write')",
      [f.people.admin.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});
it("makes duplicate creation retry-safe without granting access and hides invitations from other users", async () => {
  const result = await invite();
  expect(result.status).toBe(201);
  expect((await call("admin/staff-invitations", result.body)).data.id).toBe(
    result.data.id,
  );
  expect(
    (
      await call("admin/staff-invitations", {
        ...result.body,
        permissions: ["finance"],
      })
    ).status,
  ).toBe(409);
  expect((await invite()).status).toBe(409);
  expect(
    await one(pool, "select * from private.staff_access where user_id=$1", [
      f.people.practitioner.id,
    ]),
  ).toBeUndefined();
  const own = await call("me/staff-invitations", undefined, "practitioner");
  expect(own.status).toBe(200);
  expect(own.data.items.some((i: any) => i.id === result.data.id)).toBe(true);
  expect(JSON.stringify(own.data)).not.toContain("Synthetic staff onboarding");
  expect(
    (await call("me/staff-invitations", undefined, "requester")).data.items,
  ).toEqual([]);
  expect(
    (await respond(result.data.id, 1, "accepted", "requester")).status,
  ).toBe(403);
  expect((await revoke(result.data.id)).status).toBe(200);
  expect((await respond(result.data.id, 1, "accepted")).status).toBe(409);
});
it("rejects unsupported administrator roles and existing/self administrator targets", async () => {
  expect(
    (await invite("practitioner", { permissions: ["admin"] })).status,
  ).toBe(400);
  expect((await invite("admin")).status).toBe(409);
  const external = await invite("requester", {
    email: `future-staff-${randomUUID()}@example.test`,
  });
  expect(external.status).toBe(201);
  expect(external.data.invitee_id).toBeNull();
  expect((await revoke(external.data.id)).status).toBe(200);
});
it("enforces expiry, resend revision and cooldown, and decline grants no access", async () => {
  const r = await invite();
  expect(r.status).toBe(201);
  expect(
    (
      await call(`admin/staff-invitations/${r.data.id}/resent`, {
        revision: 1,
        reason: "Synthetic resend cooldown test",
      })
    ).status,
  ).toBe(409);
  await pool.query(
    "update private.staff_invitations set expires_at=now()-interval '1 minute',updated_at=now()-interval '2 minutes' where id=$1",
    [r.data.id],
  );
  expect((await respond(r.data.id, 1, "accepted")).status).toBe(409);
  expect(
    (
      await call("me/staff-invitations", undefined, "practitioner")
    ).data.items.find((x: any) => x.id === r.data.id).status,
  ).toBe("expired");
  const resent = await call(`admin/staff-invitations/${r.data.id}/resent`, {
    revision: 1,
    reason: "Synthetic invitation resend after expiry",
  });
  expect(resent.status).toBe(200);
  expect(resent.data.revision).toBe(2);
  expect((await respond(r.data.id, 1, "accepted")).status).toBe(409);
  expect((await respond(r.data.id, 2, "declined")).status).toBe(200);
  expect(
    await one(pool, "select * from private.staff_access where user_id=$1", [
      f.people.practitioner.id,
    ]),
  ).toBeUndefined();
});
it("blocks changed email, unverified recipient and revoked inviter at acceptance", async () => {
  const r = await invite();
  expect(r.status).toBe(201);
  await pool.query(
    "update public.profiles set email='changed-staff@example.test' where id=$1",
    [f.people.practitioner.id],
  );
  expect((await respond(r.data.id, 1, "accepted")).status).toBe(403);
  await pool.query("update public.profiles set email=$2 where id=$1", [
    f.people.practitioner.id,
    f.people.practitioner.email,
  ]);
  const before = await one(
    pool,
    "select email_confirmed_at from auth.users where id=$1",
    [f.people.practitioner.id],
  );
  await pool.query(
    "update auth.users set email_confirmed_at=null where id=$1",
    [f.people.practitioner.id],
  );
  try {
    expect((await respond(r.data.id, 1, "accepted")).status).toBe(401);
  } finally {
    await pool.query(
      "update auth.users set email_confirmed_at=$2 where id=$1",
      [f.people.practitioner.id, before.email_confirmed_at],
    );
  }
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  expect((await respond(r.data.id, 1, "accepted")).status).toBe(403);
  await pool.query("update public.profiles set is_admin=true where id=$1", [
    f.people.admin.id,
  ]);
  expect((await revoke(r.data.id)).status).toBe(200);
});
it("does not override an intervening staff-access decision", async () => {
  const r = await invite();
  expect(r.status).toBe(201);
  await pool.query(
    "insert into private.staff_access(user_id,permissions,revision) values($1,'{}',1)",
    [f.people.practitioner.id],
  );
  expect((await respond(r.data.id, 1, "accepted")).status).toBe(409);
  expect((await revoke(r.data.id)).status).toBe(200);
  await pool.query("delete from private.staff_access where user_id=$1", [
    f.people.practitioner.id,
  ]);
});
it("accepts once atomically, queues the existing access notice and requires MFA before staff work", async () => {
  const r = await invite("practitioner", {
    permissions: ["finance", "support"],
  });
  expect(r.status).toBe(201);
  const results = await Promise.all([
    respond(r.data.id, 1, "accepted"),
    respond(r.data.id, 1, "accepted"),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(
    (
      await one(
        pool,
        "select permissions from private.staff_access where user_id=$1",
        [f.people.practitioner.id],
      )
    ).permissions,
  ).toEqual(["finance", "support"]);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.staff_access_changes where user_id=$1",
        [f.people.practitioner.id],
      )
    ).n,
  ).toBe(1);
  const receipt = await one(
    pool,
    "select o.id from private.outbox o join private.staff_access_changes c on c.id=o.resource_id where c.user_id=$1 and o.event_type='staff.access_changed'",
    [f.people.practitioner.id],
  );
  expect(receipt?.id).toBeTruthy();
  expect(
    (await call("admin/staff-invitations", undefined, "practitioner")).status,
  ).toBe(403);
  expect(
    (await call("admin/finance/summary", undefined, "practitioner")).status,
  ).toBe(403);
  const history = await call(`admin/staff-invitations/${r.data.id}/history`);
  expect(history.data.items.map((i: any) => i.action)).toEqual([
    "accepted",
    "created",
  ]);
});
