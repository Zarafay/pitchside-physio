import { beforeAll, beforeEach, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomBytes } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { registerDevice, disableDevice } from "../apps/api/src/push-devices.ts";
import {
  planPush,
  claimPush,
  deliverPush,
  recoverPushClaims,
} from "../apps/api/src/push-delivery.ts";
import {
  PushTransportError,
  type PushTransport,
} from "../apps/api/src/push-transport.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
let f: RefundFixture;
const parents: string[] = [];
const scope = "offline-sns-worker-contract";
const sid = (u: any) =>
  JSON.parse(Buffer.from(u.token.split(".")[1], "base64url").toString())
    .session_id;
beforeAll(async () => {
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set notifications=jsonb_set(notifications,'{push}','true') where id=$1",
    [f.people.requester.id],
  );
});
beforeEach(async () => {
  await pool.query(
    "update private.device_tokens set enabled=false,session_id=null,revision=revision+1 where user_id=$1",
    [f.people.requester.id],
  );
});
afterAll(async () => {
  const captures = new Set<string>();
  await transaction(async (db) => {
    const events = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) for update",
        [parents],
      )
    ).map((e) => e.id);
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=any($1::uuid[]) and d.smtp_message_id is not null",
      [events],
    )) {
      const c = await findLocalCapture(d);
      if (c.outcome === "matched") captures.add(c.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]))",
      [events],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[])",
      [events],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [
      events,
    ]);
  });
  await deleteLocalCaptures(captures);
  await pool.query(
    "delete from private.device_tokens where user_id=any($1::uuid[])",
    [[f.people.requester.id, f.people.practitioner.id]],
  );
  await cleanupRefundFixture(f);
  await pool.end();
});
async function fixture(count = 1) {
  const user = f.people.requester,
    devices = [];
  for (let i = 0; i < count; i++) {
    const input = {
      platform: "android" as const,
      installation_id: randomUUID(),
      installation_secret: randomBytes(32).toString("hex"),
      token: randomBytes(80).toString("hex"),
      permission: "granted" as const,
      intent: "enable" as const,
    };
    const d = await registerDevice(user.id, sid(user), input);
    devices.push({ ...d, input });
  }
  const parent = await transaction(async (db) => {
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
      [user.id, [user.id]],
    );
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Push offline fixture','Private text must never leave through push','/profile','SECURITY') returning id",
      [e.id, user.id],
    );
    return one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status) values($1,$2,'push','unsupported') returning *",
      [n.id, user.id],
    );
  });
  parents.push(parent.id);
  const ids = await planPush(parent.id, scope);
  return { devices, parent, ids };
}
const state = (id: string) =>
  one(pool, "select * from private.push_jobs where id=$1", [id]);
function transport(): PushTransport {
  return {
    kind: "sns",
    scope,
    prepare: vi.fn(async () => ({
      endpoint:
        "arn:aws:sns:eu-west-1:123456789012:endpoint/GCM/offline/" +
        randomUUID(),
    })),
    send: vi.fn(async () => ({ messageId: "offline-" + randomUUID() })),
  };
}
async function run(id: string, t = transport()) {
  const a = await claimPush(scope, id);
  expect(a).toBeDefined();
  await deliverPush(a!, t);
  return { a: a!, t };
}
it("plans one immutable job per device and prevents provider-scope replacement", async () => {
  const x = await fixture(2);
  expect(x.ids).toHaveLength(2);
  expect(await planPush(x.parent.id, scope)).toEqual(x.ids);
  await expect(planPush(x.parent.id, "other")).rejects.toThrow();
  await expect(
    pool.query(
      "update private.push_jobs set provider_scope='other' where id=$1",
      [x.ids[0]],
    ),
  ).rejects.toThrow("immutable");
});
it("records generic delivery acceptance and aggregates concurrent devices", async () => {
  const x = await fixture(2);
  const t = transport();
  const claims = [];
  for (const id of x.ids) {
    const a = await claimPush(scope, id);
    expect(a).toBeDefined();
    claims.push(a!);
  }
  await Promise.all(claims.map((a) => deliverPush(a, t)));
  expect(
    (
      await one(pool, "select status from private.deliveries where id=$1", [
        x.parent.id,
      ])
    ).status,
  ).toBe("accepted");
  expect(t.send).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(vi.mocked(t.send).mock.calls)).not.toContain(
    "Private text",
  );
  expect(
    (
      await rows(
        pool,
        "select * from private.push_attempts where job_id=any($1::uuid[])",
        [x.ids],
      )
    ).every((a) => a.outcome === "accepted"),
  ).toBe(true);
});
it("claims and dispatches a duplicate attempt only once", async () => {
  const x = await fixture();
  const claims = await Promise.all([
    claimPush(scope, x.ids[0]),
    claimPush(scope, x.ids[0]),
  ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const t = transport();
  await Promise.all([
    deliverPush(claims.find(Boolean)!, t),
    deliverPush(claims.find(Boolean)!, t),
  ]);
  expect(t.prepare).toHaveBeenCalledTimes(1);
  expect(t.send).toHaveBeenCalledTimes(1);
  expect((await state(x.ids[0])).status).toBe("accepted");
});
it("suppresses a device revoked after planning", async () => {
  const x = await fixture();
  await disableDevice(f.people.requester.id, x.devices[0].id, 1);
  const { t } = await run(x.ids[0]);
  expect(t.prepare).not.toHaveBeenCalled();
  expect((await state(x.ids[0])).status).toBe("suppressed");
});
it("rechecks push preferences after provider preparation", async () => {
  const x = await fixture(),
    t = transport();
  t.prepare = async () => {
    await pool.query(
      "update public.profiles set notifications=jsonb_set(notifications,'{push}','false') where id=$1",
      [f.people.requester.id],
    );
    return { endpoint: "offline" };
  };
  try {
    await run(x.ids[0], t);
    expect(t.send).not.toHaveBeenCalled();
    expect((await state(x.ids[0])).status).toBe("suppressed");
  } finally {
    await pool.query(
      "update public.profiles set notifications=jsonb_set(notifications,'{push}','true') where id=$1",
      [f.people.requester.id],
    );
  }
});
it("email bounce suppression does not disable independently enabled push", async () => {
  const x = await fixture();
  await pool.query(
    "insert into private.email_suppressions(email,reason) values($1,'manual')",
    [f.people.requester.email],
  );
  try {
    await run(x.ids[0]);
    expect((await state(x.ids[0])).status).toBe("accepted");
  } finally {
    await pool.query("delete from private.email_suppressions where email=$1", [
      f.people.requester.email,
    ]);
  }
});
it("rechecks account suspension after preparation", async () => {
  const x = await fixture(),
    t = transport();
  t.prepare = async () => {
    await pool.query(
      "update public.profiles set verification_status='suspended' where id=$1",
      [f.people.requester.id],
    );
    return { endpoint: "offline" };
  };
  try {
    await run(x.ids[0], t);
    expect(t.send).not.toHaveBeenCalled();
  } finally {
    await pool.query(
      "update public.profiles set verification_status='verified' where id=$1",
      [f.people.requester.id],
    );
  }
});
it("a rotated token suppresses a previously planned notification", async () => {
  const x = await fixture();
  await registerDevice(f.people.requester.id, sid(f.people.requester), {
    ...x.devices[0].input,
    token: randomBytes(80).toString("hex"),
    intent: "refresh",
    revision: 1,
  });
  const { t } = await run(x.ids[0]);
  expect(t.send).not.toHaveBeenCalled();
  expect((await state(x.ids[0])).status).toBe("suppressed");
});
it("invalid token disables only the matching device revision", async () => {
  const x = await fixture(),
    t = transport();
  t.prepare = async () => {
    throw new PushTransportError("invalid_token");
  };
  await run(x.ids[0], t);
  expect((await state(x.ids[0])).status).toBe("failed");
  expect(
    (
      await one(pool, "select enabled from private.device_tokens where id=$1", [
        x.devices[0].id,
      ])
    ).enabled,
  ).toBe(false);
});
it("a delayed invalid-token response cannot disable a rotated registration", async () => {
  const x = await fixture(),
    t = transport();
  t.prepare = async () => {
    await registerDevice(f.people.requester.id, sid(f.people.requester), {
      ...x.devices[0].input,
      token: randomBytes(80).toString("hex"),
      intent: "refresh",
      revision: 1,
    });
    throw new PushTransportError("invalid_token");
  };
  await run(x.ids[0], t);
  expect(
    await one(
      pool,
      "select enabled,revision from private.device_tokens where id=$1",
      [x.devices[0].id],
    ),
  ).toMatchObject({ enabled: true, revision: 2 });
});
it("uncertain provider acceptance is held without automatic replay", async () => {
  const x = await fixture(),
    t = transport();
  t.send = vi.fn(async () => {
    throw Error("private provider network response");
  });
  await run(x.ids[0], t);
  expect(await state(x.ids[0])).toMatchObject({
    status: "ambiguous",
    error: "PUSH_AMBIGUOUS",
  });
  expect(await claimPush(scope, x.ids[0])).toBeUndefined();
  expect(JSON.stringify(await state(x.ids[0]))).not.toContain(
    "private provider",
  );
});
it("explicit throttling retries at most six times", async () => {
  const x = await fixture(),
    t = transport();
  t.send = vi.fn(async () => {
    throw new PushTransportError("retryable");
  });
  for (let i = 0; i < 6; i++) {
    await run(x.ids[0], t);
    await pool.query(
      "update private.push_jobs set next_attempt_at=now() where id=$1",
      [x.ids[0]],
    );
  }
  expect(await state(x.ids[0])).toMatchObject({
    status: "failed",
    attempts: 6,
  });
  expect(await claimPush(scope, x.ids[0])).toBeUndefined();
  expect(t.send).toHaveBeenCalledTimes(6);
});
it("expired pre-send claim is recoverable but stale owner cannot send", async () => {
  const x = await fixture(),
    a = await claimPush(scope, x.ids[0]);
  await pool.query(
    "update private.push_jobs set lease_expires_at=now()-interval '1 second' where id=$1",
    [x.ids[0]],
  );
  await recoverPushClaims(scope);
  const t = transport();
  await deliverPush(a!, t);
  expect(t.prepare).not.toHaveBeenCalled();
  await run(x.ids[0], t);
  expect(t.send).toHaveBeenCalledTimes(1);
});
it("expiry after the committed send boundary is held, and late response cannot trigger retry", async () => {
  const x = await fixture(),
    t = transport();
  t.send = vi.fn(async () => {
    await pool.query(
      "update private.push_jobs set lease_expires_at=now()-interval '1 second' where id=$1",
      [x.ids[0]],
    );
    await recoverPushClaims(scope);
    return { messageId: "late-accepted" };
  });
  await run(x.ids[0], t);
  expect((await state(x.ids[0])).status).toBe("ambiguous");
  expect(await claimPush(scope, x.ids[0])).toBeUndefined();
  expect(
    (
      await one(
        pool,
        "select outcome from private.push_attempts where job_id=$1",
        [x.ids[0]],
      )
    ).outcome,
  ).toBe("ambiguous");
});
it("retains immutable provider acceptance evidence and private table privileges", async () => {
  const x = await fixture();
  await run(x.ids[0]);
  await expect(
    pool.query(
      "update private.push_attempts set provider_id='replacement' where job_id=$1",
      [x.ids[0]],
    ),
  ).rejects.toThrow("immutable");
  for (const role of ["anon", "authenticated"])
    await expect(
      transaction(async (db) => {
        await db.query("set local role " + role);
        await db.query("select * from private.push_jobs");
      }),
    ).rejects.toThrow();
  const p = await one(
    pool,
    "select has_table_privilege('pitchside_api','private.push_jobs','DELETE') allowed",
  );
  expect(p.allowed).toBe(false);
});
it("exposes safe per-device admin counts, never tokens or provider endpoints", async () => {
  const x = await fixture(2);
  await run(x.ids[0]);
  const t = transport();
  t.send = async () => {
    throw new PushTransportError("ambiguous");
  };
  await run(x.ids[1], t);
  const result = await readAdminQueue("deliveries", {
    filter: "all",
    q: x.parent.id,
  });
  const encoded = JSON.stringify(result);
  expect(encoded).toContain("push_accepted");
  expect(encoded).toContain("push_ambiguous");
  expect(encoded).not.toContain(x.devices[0].input.token);
  expect(encoded).not.toContain("arn:aws");
});
it("blocks a device revoked during endpoint preparation", async () => {
  const x = await fixture(),
    t = transport();
  t.prepare = async () => {
    await disableDevice(f.people.requester.id, x.devices[0].id, 1);
    return { endpoint: "offline" };
  };
  await run(x.ids[0], t);
  expect(t.send).not.toHaveBeenCalled();
  expect((await state(x.ids[0])).status).toBe("suppressed");
});
it("holds an accepted send when persistence fails without sending twice", async () => {
  const x = await fixture(),
    t = transport();
  t.send = vi.fn(async () => ({ messageId: "offline-receipt-write-fail" }));
  await pool.query(
    `create function private.test_push_receipt_failure() returns trigger language plpgsql as $$ begin if new.provider_id='offline-receipt-write-fail' then raise exception 'synthetic receipt failure';end if;return new;end $$;create trigger test_push_receipt_failure before update on private.push_attempts for each row execute function private.test_push_receipt_failure()`,
  );
  try {
    await run(x.ids[0], t);
    expect((await state(x.ids[0])).status).toBe("ambiguous");
    expect(await claimPush(scope, x.ids[0])).toBeUndefined();
    expect(t.send).toHaveBeenCalledTimes(1);
  } finally {
    await pool.query(
      "drop trigger test_push_receipt_failure on private.push_attempts;drop function private.test_push_receipt_failure()",
    );
  }
});
it("emits one administrator incident for a terminal parent without incident loops", async () => {
  const x = await fixture(2),
    t = transport();
  t.send = async () => {
    throw new PushTransportError("permanent");
  };
  const claims = [];
  for (const id of x.ids) {
    const a = await claimPush(scope, id);
    expect(a).toBeDefined();
    claims.push(a!);
  }
  await Promise.all(claims.map((a) => deliverPush(a, t)));
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.outbox where resource_id=$1 and event_type='ops.delivery_dead_letter'",
        [x.parent.id],
      )
    ).n,
  ).toBe(1);
  await pool.query(
    "update private.outbox set event_type='ops.delivery_dead_letter' where id=(select event_id from public.notifications where id=$1)",
    [x.parent.notification_id],
  );
  await recoverPushClaims(scope);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.outbox where resource_id=$1 and event_type='ops.delivery_dead_letter'",
        [x.parent.id],
      )
    ).n,
  ).toBe(1);
});
it("admin diagnostics reject other roles and push cannot use the email retry endpoint", async () => {
  const x = await fixture();
  const path = `http://localhost:4100/api/v1/admin/queues/deliveries?q=${x.parent.id}`;
  for (const actor of [
    undefined,
    f.people.requester,
    f.people.practitioner,
    f.people.password,
  ]) {
    const r = await fetch(path, {
      headers: actor ? { authorization: `Bearer ${actor.token}` } : {},
    });
    expect([401, 403]).toContain(r.status);
  }
  const result = await fetch(path, {
    headers: { authorization: `Bearer ${f.people.admin.token}` },
  });
  expect(result.status).toBe(200);
  const retry = await fetch(
    `http://localhost:4100/api/v1/admin/deliveries/${x.parent.id}/retry`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${f.people.admin.token}`,
        "content-type": "application/json",
      },
      body: "{}",
    },
  );
  expect(retry.status).toBe(409);
});

it("skips a parent locked by account cleanup before claiming a child", async () => {
  const x = await fixture(),
    block = await pool.connect();
  let work: ReturnType<typeof claimPush> | undefined;
  try {
    await block.query("begin");
    await block.query(
      "select id from private.deliveries where id=$1 for update",
      [x.parent.id],
    );
    work = claimPush(scope, x.ids[0]);
    expect(
      await Promise.race([
        work.then(() => "returned"),
        new Promise((r) => setTimeout(() => r("blocked"), 1000)),
      ]),
    ).toBe("returned");
    expect(await work).toBeUndefined();
  } finally {
    await block.query("rollback");
    block.release();
    await work;
  }
});
it("recovery skips a parent being removed rather than locking its child first", async () => {
  const x = await fixture();
  await claimPush(scope, x.ids[0]);
  await pool.query(
    "update private.push_jobs set lease_expires_at=now()-interval '1 second' where id=$1",
    [x.ids[0]],
  );
  const block = await pool.connect();
  let work: ReturnType<typeof recoverPushClaims> | undefined;
  try {
    await block.query("begin");
    await block.query(
      "select id from private.deliveries where id=$1 for update",
      [x.parent.id],
    );
    work = recoverPushClaims(scope);
    expect(
      await Promise.race([
        work,
        new Promise((r) => setTimeout(() => r("blocked"), 1000)),
      ]),
    ).toBe(0);
  } finally {
    await block.query("rollback");
    block.release();
    await work;
  }
  expect(await recoverPushClaims(scope)).toBe(1);
});
it("provider completion cannot deadlock parent cascade deletion", async () => {
  const x = await fixture(),
    a = await claimPush(scope, x.ids[0]),
    t = transport();
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => (enter = r)),
    resume = new Promise<void>((r) => (release = r));
  t.send = async () => {
    enter();
    await resume;
    return { messageId: "offline-closure-race" };
  };
  const work = deliverPush(a!, t);
  await entered;
  const block = await pool.connect();
  try {
    await block.query("begin");
    const pid = (await block.query("select pg_backend_pid() pid")).rows[0].pid;
    await block.query(
      "select id from private.deliveries where id=$1 for update",
      [x.parent.id],
    );
    release();
    let waiting = false;
    for (let i = 0; i < 100; i++) {
      waiting = !!(await one(
        pool,
        "select 1 from pg_stat_activity where pg_blocking_pids(pid) @> ARRAY[$1::integer]",
        [pid],
      ));
      if (waiting) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(waiting).toBe(true);
    await block.query("delete from private.deliveries where id=$1", [
      x.parent.id,
    ]);
    await block.query("commit");
    await work;
    expect(await state(x.ids[0])).toBeUndefined();
  } finally {
    await block.query("rollback");
    block.release();
    release();
    await work;
  }
});
it("flags an uncertain device immediately while another device is still queued", async () => {
  const x = await fixture(2),
    t = transport();
  t.send = async () => {
    throw new PushTransportError("ambiguous");
  };
  await run(x.ids[0], t);
  expect(
    (
      await one(pool, "select status from private.deliveries where id=$1", [
        x.parent.id,
      ])
    ).status,
  ).toBe("ambiguous");
  expect((await state(x.ids[1])).status).toBe("queued");
  await run(x.ids[1]);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.outbox where resource_id=$1",
        [x.parent.id],
      )
    ).n,
  ).toBe(1);
});
