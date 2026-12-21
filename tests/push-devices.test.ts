import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { pool, one, transaction } from "../apps/api/src/db.ts";
import { registerDevice } from "../apps/api/src/push-devices.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
let f: RefundFixture;
const ids: string[] = [];
const body = () => ({
  installation_id: randomUUID(),
  installation_secret: randomBytes(32).toString("hex"),
  platform: "android" as const,
  token: `fcm:${randomBytes(80).toString("hex")}`,
  permission: "granted" as const,
  intent: "enable" as const,
});
const sid = (u: any) =>
  JSON.parse(Buffer.from(u.token.split(".")[1], "base64url").toString())
    .session_id;
const api = async (
  path: string,
  u?: any,
  data?: unknown,
  method = data === undefined ? "GET" : "POST",
) => {
  const r = await fetch(`http://localhost:4100/api/v1${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(u ? { authorization: `Bearer ${u.token}` } : {}),
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  return { status: r.status, body: await r.json() };
};
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  await pool.query(
    "delete from private.device_tokens where user_id=any($1::uuid[])",
    [
      Object.values(f.people)
        .filter((p: any) => p?.id)
        .map((p: any) => p.id),
    ],
  );
  await pool.query(
    "delete from private.audit where resource_id=any($1::uuid[])",
    [ids],
  );
  await cleanupRefundFixture(f);
  await pool.end();
});
async function register(u = f.people.requester, v = body()) {
  const r = await api("/devices", u, v);
  expect(r.status).toBe(200);
  ids.push(r.body.id);
  return { v, d: r.body };
}
it("registers a session-bound installation without exposing token or proof", async () => {
  const { v, d } = await register();
  expect(d).toMatchObject({
    enabled: true,
    delivery_configured: false,
    revision: 1,
  });
  const row = await one(
    pool,
    "select * from private.device_tokens where id=$1",
    [d.id],
  );
  expect(row.session_id).toBe(sid(f.people.requester));
  expect(row.installation_hash).toBe(
    createHash("sha256").update(v.installation_secret).digest("hex"),
  );
  const list = await api("/devices", f.people.requester);
  expect(list.status).toBe(200);
  expect(list.body.devices.find((x: any) => x.id === d.id)).toMatchObject({
    current_session: true,
    enabled: true,
    expired: false,
  });
  for (const secret of [
    v.token,
    v.installation_secret,
    v.installation_id,
    row.session_id,
  ])
    expect(JSON.stringify(list.body)).not.toContain(secret);
});
it("rejects the legacy endpoint shape, bad native token, permission denial and injected ownership", async () => {
  for (const v of [
    { platform: "android", token: "a".repeat(40) },
    { ...body(), platform: "ios", token: "not-hex:".repeat(10) },
    { ...body(), permission: "denied" },
    { ...body(), user_id: f.people.admin.id },
  ])
    expect((await api("/devices", f.people.requester, v)).status).toBe(400);
});
it("prevents cross-account token theft without the original installation proof", async () => {
  const { v, d } = await register();
  expect(
    (
      await api("/devices", f.people.practitioner, {
        ...body(),
        token: v.token,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await api("/devices", f.people.practitioner, {
        ...v,
        installation_secret: randomBytes(32).toString("hex"),
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await one(pool, "select user_id from private.device_tokens where id=$1", [
        d.id,
      ])
    ).user_id,
  ).toBe(f.people.requester.id);
});
it("permits deliberate shared-device account switching only with installation proof", async () => {
  const { v, d } = await register();
  const r = await api("/devices", f.people.practitioner, v);
  expect(r.status).toBe(200);
  expect(r.body.id).toBe(d.id);
  expect(
    (await api("/devices", f.people.requester)).body.devices.some(
      (x: any) => x.id === d.id,
    ),
  ).toBe(false);
  expect(
    (
      await api(`/devices/${d.id}/disable`, f.people.requester, {
        revision: r.body.revision,
      })
    ).status,
  ).toBe(404);
});
it("rotates a token with revision fencing and rejects stale refresh", async () => {
  const { v, d } = await register();
  const token = `new:${randomBytes(80).toString("hex")}`;
  const r = await api("/devices", f.people.requester, {
    ...v,
    token,
    intent: "refresh",
    revision: d.revision,
  });
  expect(r.status).toBe(200);
  expect(
    (
      await api("/devices", f.people.requester, {
        ...v,
        intent: "refresh",
        revision: d.revision,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await one(pool, "select token from private.device_tokens where id=$1", [
        d.id,
      ])
    ).token,
  ).toBe(token);
});
it("remote disable cannot be undone by background refresh or a stale revocation", async () => {
  const { v, d } = await register();
  expect(
    (
      await api(`/devices/${d.id}/disable`, f.people.requester, {
        revision: d.revision,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await api("/devices", f.people.requester, {
        ...v,
        intent: "refresh",
        revision: d.revision,
      })
    ).status,
  ).toBe(409);
  const enabled = await api("/devices", f.people.requester, v);
  expect(enabled.status).toBe(200);
  expect(
    (
      await api(`/devices/${d.id}/disable`, f.people.requester, {
        revision: d.revision,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await one(pool, "select enabled from private.device_tokens where id=$1", [
        d.id,
      ])
    ).enabled,
  ).toBe(true);
});
it("serializes simultaneous registration of the same installation", async () => {
  const v = body();
  const result = await Promise.all([
    api("/devices", f.people.requester, v),
    api("/devices", f.people.practitioner, v),
  ]);
  expect(result.map((x) => x.status)).toEqual([200, 200]);
  expect(result[0].body.id).toBe(result[1].body.id);
  ids.push(result[0].body.id);
  const c = await one(
    pool,
    "select count(*)::int n from private.device_tokens where installation_id=$1",
    [v.installation_id],
  );
  expect(c.n).toBe(1);
});
it("logout atomically disables device registrations for that session", async () => {
  const client = createAuthClient(),
    login = await client.auth.signInWithPassword({
      email: f.people.requester.email,
      password: localDemoPassword(),
    });
  expect(login.error).toBeNull();
  const u = { ...f.people.requester, token: login.data.session!.access_token };
  const { v, d } = await register(u);
  const r = await fetch("http://localhost:4100/api/auth/logout", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${u.token}`,
    },
    body: "{}",
  });
  expect(r.status).toBe(200);
  const row = await one(
    pool,
    "select enabled,session_id from private.device_tokens where id=$1",
    [d.id],
  );
  expect(row).toEqual({ enabled: false, session_id: null });
  await expect(registerDevice(u.id, sid(u), v)).rejects.toMatchObject({
    status: 401,
  });
});
it("enforces administrator MFA, signed-in access and suspension at registration", async () => {
  expect((await api("/devices", undefined, body())).status).toBe(401);
  expect((await api("/devices", f.people.password, body())).status).toBe(403);
  await register(f.people.admin);
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [f.people.practitioner.id],
  );
  try {
    expect((await api("/devices", f.people.practitioner, body())).status).toBe(
      403,
    );
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.practitioner.id],
    );
  }
});
it("invalidates bindings when sessions are deleted directly and protects identity columns", async () => {
  const client = createAuthClient(),
    login = await client.auth.signInWithPassword({
      email: f.people.requester.email,
      password: localDemoPassword(),
    });
  const u = { ...f.people.requester, token: login.data.session!.access_token };
  const { d } = await register(u);
  await pool.query("delete from auth.sessions where id=$1", [sid(u)]);
  expect(
    (
      await one(pool, "select enabled from private.device_tokens where id=$1", [
        d.id,
      ])
    ).enabled,
  ).toBe(false);
  await expect(
    pool.query(
      "update private.device_tokens set installation_hash=$2 where id=$1",
      [d.id, "0".repeat(64)],
    ),
  ).rejects.toThrow("identity");
  for (const role of ["anon", "authenticated"])
    await expect(
      transaction(async (db) => {
        await db.query(`set local role ${role}`);
        await db.query("select * from private.device_tokens");
      }),
    ).rejects.toThrow("permission denied");
});
it("resolves notification navigation only from an owned server record", async () => {
  const e = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
    [f.people.requester.id, [f.people.requester.id]],
  );
  const n = await one(
    pool,
    "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'QA push route','Private body','/settings','SECURITY') returning id",
    [e.id, f.people.requester.id],
  );
  expect(
    (await api(`/notifications/${n.id}`, f.people.requester)).body,
  ).toEqual({ id: n.id, href: "/settings" });
  expect(
    (await api(`/notifications/${n.id}`, f.people.practitioner)).status,
  ).toBe(404);
  expect((await api(`/notifications/${n.id}`)).status).toBe(401);
});
