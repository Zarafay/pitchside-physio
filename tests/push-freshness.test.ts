import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { registerDevice } from "../apps/api/src/push-devices.ts";
import {
  planPush,
  planNextPush,
  expireUnplannedPush,
  claimPush,
  deliverPush,
} from "../apps/api/src/push-delivery.ts";
import {
  PushTransportError,
  type PushTransport,
} from "../apps/api/src/push-transport.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { runWorker } from "../apps/api/src/events.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
let f: RefundFixture;
const scope = "offline-freshness",
  ids: string[] = [];
beforeAll(async () => {
  f = await createRefundFixture();
  const u = f.people.requester,
    sid = JSON.parse(
      Buffer.from(u.token.split(".")[1], "base64url").toString(),
    ).session_id;
  await pool.query(
    "update public.profiles set notifications=jsonb_set(notifications,'{push}','true') where id=$1",
    [u.id],
  );
  await registerDevice(u.id, sid, {
    platform: "android",
    token: randomBytes(80).toString("hex"),
    installation_id: randomUUID(),
    installation_secret: randomBytes(32).toString("hex"),
    permission: "granted",
    intent: "enable",
  });
  await runWorker();
});
afterAll(async () => {
  await pool.query("delete from private.device_tokens where user_id=$1", [
    f.people.requester.id,
  ]);
  await cleanupRefundFixture(f);
  await pool.end();
});
async function fixture(age = 0) {
  const u = f.people.requester.id;
  const e = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at,created_at) values('preferences.changed','profile',$1,$2,now(),clock_timestamp()-make_interval(secs=>$3)) returning id,created_at",
    [u, [u], age],
  );
  const n = await one(
    pool,
    "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Push freshness QA','Local fixture','/profile','SECURITY') returning id,created_at",
    [e.id, u],
  );
  const d = await one(
    pool,
    "insert into private.deliveries(notification_id,user_id,channel,status) values($1,$2,'push','unsupported') returning *",
    [n.id, u],
  );
  ids.push(d.id);
  return { ...d, event: e, notification: n };
}
const parent = (id: string) =>
  one(pool, "select * from private.deliveries where id=$1", [id]);
const job = (id: string) =>
  one(pool, "select * from private.push_jobs where id=$1", [id]);
const waitForExpiry = async (d: any) => {
  await pool.query(
    "select pg_sleep(greatest(0,extract(epoch from $1::timestamptz-clock_timestamp())+0.04))",
    [d.push_expires_at],
  );
};
function transport(): PushTransport {
  return {
    kind: "sns",
    scope,
    prepare: vi.fn(async () => ({
      endpoint:
        "arn:aws:sns:eu-west-1:123456789012:endpoint/GCM/offline/" +
        randomUUID(),
    })),
    send: vi.fn(async () => ({ messageId: randomUUID() })),
  };
}
async function isolated<T>(keep: string[], action: () => Promise<T>) {
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query(
      "select id from private.deliveries where channel='push' and status='unsupported' and not(id=any($1::uuid[])) for update",
      [keep],
    );
    return await action();
  } finally {
    await db.query("rollback");
    db.release();
  }
}
it("anchors the deadline to the original event despite delayed notification creation", async () => {
  const d = await fixture(200);
  expect(
    new Date(d.push_expires_at).getTime() -
      new Date(d.event.created_at).getTime(),
  ).toBe(300000);
  expect(
    new Date(d.push_expires_at).getTime() -
      new Date(d.notification.created_at).getTime(),
  ).toBeLessThan(101000);
  expect(d.push_policy_version).toBe("provisional-v1");
});
it("expired planning never creates device work or removes the inbox entry", async () => {
  const d = await fixture(360);
  const email = await one(
    pool,
    "insert into private.deliveries(notification_id,user_id,channel,status,error) values($1,$2,'email','suppressed','FIXTURE_EXISTING_EMAIL') returning id",
    [d.notification.id, f.people.requester.id],
  );
  expect(await planPush(d.id, scope)).toEqual([]);
  expect(await parent(d.id)).toMatchObject({
    status: "suppressed",
    error: "PUSH_EXPIRED",
  });
  expect(await parent(email.id)).toMatchObject({
    status: "suppressed",
    error: "FIXTURE_EXISTING_EMAIL",
    push_expires_at: null,
    push_policy_version: null,
  });
  const admin = await readAdminQueue("deliveries", {
    filter: "suppressed",
    q: d.id,
  });
  expect(admin.items[0]).toMatchObject({
    id: d.id,
    status: "suppressed",
    error: "PUSH_EXPIRED",
  });
  expect(
    await one(pool, "select id from public.notifications where id=$1", [
      d.notification.id,
    ]),
  ).toBeTruthy();
});
it("policy changes affect only future intents and cannot extend a saved deadline", async () => {
  const original = await one(pool, "select * from private.push_policy"),
    d = await fixture();
  try {
    await pool.query(
      "update private.push_policy set max_age_seconds=600,version='qa-future-policy'",
    );
    const next = await fixture();
    expect(
      new Date(next.push_expires_at).getTime() -
        new Date(next.event.created_at).getTime(),
    ).toBe(600000);
    expect(next.push_policy_version).toBe("qa-future-policy");
    expect((await parent(d.id)).push_expires_at).toEqual(d.push_expires_at);
    await expect(
      pool.query(
        "update private.deliveries set push_expires_at=push_expires_at+interval '1 hour' where id=$1",
        [d.id],
      ),
    ).rejects.toThrow("immutable");
    await expect(
      pool.query(
        "update private.deliveries set push_policy_version='other' where id=$1",
        [d.id],
      ),
    ).rejects.toThrow("immutable");
  } finally {
    await pool.query(
      "update private.push_policy set max_age_seconds=$1,version=$2",
      [original.max_age_seconds, original.version],
    );
  }
});
it("runtime and public roles cannot edit policy and callers cannot assign deadlines", async () => {
  const rights = await one(
    pool,
    "select has_table_privilege('pitchside_api','private.push_policy','UPDATE') runtime_write,has_table_privilege('anon','private.push_policy','SELECT') anon_read,has_table_privilege('authenticated','private.push_policy','SELECT') auth_read",
  );
  expect(Object.values(rights)).toEqual([false, false, false]);
  const d = await fixture();
  await pool.query("delete from private.deliveries where id=$1", [d.id]);
  await expect(
    pool.query(
      "insert into private.deliveries(notification_id,user_id,channel,status,push_expires_at) values($1,$2,'push','unsupported',now()+interval '1 year')",
      [d.notification.id, f.people.requester.id],
    ),
  ).rejects.toThrow("server assigned");
});
it("suppresses a claimed job that expires before endpoint preparation without provider IO", async () => {
  const d = await fixture(298),
    [id] = await planPush(d.id, scope),
    a = (await claimPush(scope, id))!,
    t = transport();
  await waitForExpiry(d);
  await deliverPush(a, t);
  expect(t.prepare).not.toHaveBeenCalled();
  expect(t.send).not.toHaveBeenCalled();
  expect(await job(id)).toMatchObject({
    status: "suppressed",
    error: "PUSH_EXPIRED",
  });
  expect((await parent(d.id)).error).toBe("PUSH_EXPIRED");
});
it("rechecks database time after slow preparation before the immutable send boundary", async () => {
  const d = await fixture(298),
    [id] = await planPush(d.id, scope),
    a = (await claimPush(scope, id))!,
    t = transport();
  t.prepare = vi.fn(async () => {
    await waitForExpiry(d);
    return { endpoint: "offline-endpoint" };
  });
  await deliverPush(a, t);
  expect(t.send).not.toHaveBeenCalled();
  expect((await job(id)).error).toBe("PUSH_EXPIRED");
  expect(
    await one(pool, "select id from private.push_attempts where id=$1", [
      a.claimToken,
    ]),
  ).toBeUndefined();
});
it("records a definitive adapter expiry separately from uncertain provider acceptance", async () => {
  const d = await fixture(),
    [id] = await planPush(d.id, scope),
    a = (await claimPush(scope, id))!,
    t = transport();
  t.send = vi.fn(async (notice) => {
    expect(notice.expiresAt).toBe(new Date(d.push_expires_at).getTime());
    throw new PushTransportError("expired");
  });
  await deliverPush(a, t);
  expect(await job(id)).toMatchObject({
    status: "suppressed",
    error: "PUSH_EXPIRED",
  });
  expect(
    await one(
      pool,
      "select outcome,provider_id from private.push_attempts where id=$1",
      [a.claimToken],
    ),
  ).toEqual({ outcome: "expired", provider_id: null });
  expect(await claimPush(scope, id)).toBeUndefined();
});
it("retry backoff preserves the original deadline and expires without another provider call", async () => {
  const d = await fixture(298),
    [id] = await planPush(d.id, scope),
    a = (await claimPush(scope, id))!,
    t = transport();
  t.send = vi.fn(async () => {
    throw new PushTransportError("retryable");
  });
  await deliverPush(a, t);
  expect((await job(id)).status).toBe("queued");
  await waitForExpiry(d);
  await pool.query(
    "update private.push_jobs set next_attempt_at=now() where id=$1",
    [id],
  );
  const b = (await claimPush(scope, id))!;
  await deliverPush(b, t);
  expect(t.send).toHaveBeenCalledTimes(1);
  expect((await job(id)).error).toBe("PUSH_EXPIRED");
  expect((await parent(d.id)).push_expires_at).toEqual(d.push_expires_at);
});
it("fresh discovery bypasses expired backlog and concurrent planners cannot duplicate a parent", async () => {
  const old = await fixture(360),
    a = await fixture(),
    b = await fixture();
  await isolated([old.id, a.id, b.id], async () => {
    const planned = await Promise.all([
      planNextPush(scope),
      planNextPush(scope),
    ]);
    expect(planned.map((p) => p!.deliveryId).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    expect(planned.every((p) => p!.jobs.length === 1)).toBe(true);
    expect((await parent(old.id)).status).toBe("unsupported");
  });
});
it("expiry sweeping is bounded, skips locked rows, and leaves fresh intents untouched", async () => {
  const a = await fixture(380),
    b = await fixture(360),
    c = await fixture();
  await isolated([a.id, b.id, c.id], async () => {
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query(
        "select id from private.deliveries where id=$1 for update",
        [a.id],
      );
      expect(await expireUnplannedPush(1)).toBe(1);
      expect((await parent(b.id)).status).toBe("suppressed");
      expect((await parent(a.id)).status).toBe("unsupported");
      expect((await parent(c.id)).status).toBe("unsupported");
    } finally {
      await db.query("rollback");
      db.release();
    }
  });
  await expect(expireUnplannedPush(101)).rejects.toThrow();
  await expect(expireUnplannedPush(0)).rejects.toThrow();
});
