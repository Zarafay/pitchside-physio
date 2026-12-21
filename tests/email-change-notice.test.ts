import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import pg from "pg";
import { parse } from "dotenv";
import {
  authAdmin,
  createAuthClient,
  activeSession,
} from "../apps/api/src/auth.ts";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  fanoutEventBatch,
  processEvents,
  deliverEmails,
  claimLockedEmail,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import {
  formerEmailContext,
  purgeEmailChangeAddresses,
} from "../apps/api/src/email-change-notice.ts";
import {
  EmailTransportError,
  type EmailTransport,
} from "../apps/api/src/email-transport.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import { emailQueueSource } from "../apps/api/src/email-queue-source.ts";
import { pipelineConfiguration } from "./helpers/notification-runtime-provider.ts";

const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(() => capacityPolicy.setup());
const accounts: { id: string; tag: string; email: string; former: string }[] =
  [];
const captures = new Set<string>();
async function account() {
  const tag = randomUUID(),
    email = `former-notice-${tag}@example.test`,
    former = `former-before-${tag}@example.test`;
  const r = await authAdmin.auth.admin.createUser({
    email,
    password: "NoticeSynthetic!2026",
    email_confirm: true,
  });
  expect(r.error).toBeNull();
  const a = { id: r.data.user!.id, tag, email, former };
  accounts.push(a);
  await pool.query(
    "insert into public.profiles(id,email,full_name,profession) values($1,$2,'Synthetic former mailbox','Club organiser')",
    [a.id, a.email],
  );
  return a;
}
async function fixture(ttl = 3600, queue = false, fanout = true) {
  const a = await account();
  return transaction(async (db) => {
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,next_attempt_at) values('auth.email_changed','profile',$1,$2,clock_timestamp()+interval '1 hour') returning *",
      [a.id, [a.id]],
    );
    await db.query(
      "insert into private.email_change_notices(event_id,user_id,former_email,created_at,expires_at) values($1,$2,$3,clock_timestamp()-interval '1 day',clock_timestamp()+make_interval(secs=>$4))",
      [e.id, a.id, a.former, ttl],
    );
    const source = queue
      ? emailQueueSource(pipelineConfiguration().email)
      : undefined;
    if (fanout) await fanoutEventBatch(db, [e], source);
    await db.query(
      "update private.deliveries set next_attempt_at=now()+interval '1 hour' where user_id=$1",
      [a.id],
    );
    const ds = await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and channel='email'",
      [e.id],
    );
    return {
      a,
      e,
      source,
      primary: ds.find((d) => d.delivery_role === "primary"),
      former: ds.find((d) => d.delivery_role === "former_email"),
    };
  });
}
async function claim(id: string) {
  return transaction(async (db) => {
    await db.query("select id from private.deliveries where id=$1 for update", [
      id,
    ]);
    return claimLockedEmail(db, id);
  });
}
const state = (id: string) =>
  one(pool, "select * from private.deliveries where id=$1", [id]);
const transport = (): EmailTransport => ({
  kind: "mailpit",
  scope: "local",
  send: vi.fn(async () => ({ messageId: randomUUID() })),
});
const expiry = async (event: string) => {
  // Observe the database deadline itself; a completed sleep is not proof that
  // the receipt is expired when local wall-clock time changes during a run.
  await expect.poll(async () =>
    (await one(pool, "select expires_at<=clock_timestamp() expired from private.email_change_notices where event_id=$1", [event]))?.expired,
    { timeout: 5000, interval: 25 },
  ).toBe(true);
};
afterAll(async () => {
  await pool.query(
    "delete from private.email_provider_health where source_key=$1",
    [createHash("sha256").update(JSON.stringify(["eu-west-1","123456789012","offline-former-notice","pitchsidephysio.ie"])).digest("hex")],
  );
  for (const a of accounts) {
    const messages = await fetch(
      "http://127.0.0.1:55424/api/v1/search?" +
        new URLSearchParams({ query: a.tag, limit: "100" }),
    ).then((r) => r.json());
    for (const m of messages.messages) captures.add(m.ID);
    await transaction(async (db) => {
      await db.query(
        "select id from private.outbox where resource_id=$1 for update",
        [a.id],
      );
      await db.query(
        "delete from private.email_suppressions where email=any($1::text[])",
        [[a.email, a.former]],
      );
      await db.query("delete from private.deliveries where user_id=$1", [a.id]);
      await db.query("delete from public.notifications where user_id=$1", [
        a.id,
      ]);
      await db.query("delete from private.outbox where resource_id=$1", [a.id]);
      await db.query("delete from private.audit where resource_id=$1", [a.id]);
      await db.query("delete from private.deletion_requests where user_id=$1", [
        a.id,
      ]);
      await db.query("delete from public.profiles where id=$1", [a.id]);
    });
    expect((await authAdmin.auth.admin.deleteUser(a.id)).error).toBeNull();
  }
  await deleteLocalCaptures(captures);
  await capacityPolicy.cleanup();
  await pool.end();
});

it("captures actual committed Auth changes at both addresses with one private inbox notification", async () => {
  const a = await account(),
    next = `former-next-${a.tag}@example.test`;
  expect(
    (
      await authAdmin.auth.admin.updateUserById(a.id, {
        email: next,
        email_confirm: true,
      })
    ).error,
  ).toBeNull();
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='auth.email_changed'",
    [a.id],
  );
  const receipt = await one(
    pool,
    "select * from private.email_change_notices where event_id=$1",
    [e.id],
  );
  expect(receipt.former_email).toBe(a.email);
  expect(
    new Date(receipt.expires_at).getTime() -
      new Date(receipt.created_at).getTime(),
  ).toBeGreaterThan(604799000);
  expect(e.metadata).toEqual({});
  await expect
    .poll(
      async () => {
        await processEvents();
        await deliverEmails();
        return (
          await rows(
            pool,
            "select d.status from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and channel='email'",
            [e.id],
          )
        ).filter((d) => d.status === "accepted").length;
      },
      { timeout: 15000, interval: 100 },
    )
    .toBe(2);
  const ds = await rows(
    pool,
    "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and channel='email'",
    [e.id],
  );
  expect(ds.map((d) => d.smtp_recipient).sort()).toEqual(
    [a.email, next].sort(),
  );
  expect(
    await rows(pool, "select id from public.notifications where event_id=$1", [
      e.id,
    ]),
  ).toHaveLength(1);
  for (const d of ds) {
    const evidence = await findLocalCapture(d);
    expect(evidence.outcome).toBe("matched");
    if (evidence.outcome !== "matched") throw Error("Missing local capture");
    captures.add(evidence.capture_id);
    const m = await fetch(
      "http://127.0.0.1:55424/api/v1/message/" + evidence.capture_id,
    ).then((r) => r.json());
    expect(m.Text).not.toContain(a.email);
    expect(m.Text).not.toContain(next);
    if (d.delivery_role === "former_email") {
      expect(m.Text).toContain("If you did not make this change");
      expect(m.Text).toContain("http://localhost:3008/support");
    }
  }
}, 20000);

it("deduplicates both purposes and binds both to the same durable email queue", async () => {
  const f = await fixture(3600, true);
  await transaction((db) => fanoutEventBatch(db, [f.e], f.source));
  const ds = await rows(
    pool,
    "select * from private.deliveries where user_id=$1 and channel='email'",
    [f.a.id],
  );
  expect(ds).toHaveLength(2);
  expect(new Set(ds.map((d) => d.delivery_role)).size).toBe(2);
  expect(
    ds.every(
      (d) =>
        d.email_queue_scope === f.source!.scope &&
        d.email_provider_scope === f.source!.providerScope,
    ),
  ).toBe(true);
  expect(
    await rows(pool, "select id from public.notifications where event_id=$1", [
      f.e.id,
    ]),
  ).toHaveLength(1);
});
it("never reconstructs a former address for legacy events without a trusted receipt", async () => {
  const a = await account();
  await transaction(async (db) => {
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids) values('auth.email_changed','profile',$1,$2) returning *",
      [a.id, [a.id]],
    );
    await fanoutEventBatch(db, [e]);
    await db.query(
      "update private.deliveries set next_attempt_at=now()+interval '1 hour' where user_id=$1",
      [a.id],
    );
  });
  expect(
    await rows(
      pool,
      "select id from private.deliveries where user_id=$1 and delivery_role='former_email'",
      [a.id],
    ),
  ).toHaveLength(0);
});
it("keeps the captured destination after profile changes and ignores optional email preferences", async () => {
  const f = await fixture(),
    send = transport();
  await pool.query(
    "update public.profiles set email=$2,notifications='{}'::jsonb where id=$1",
    [f.a.id, `later-${f.a.tag}@example.test`],
  );
  const c = await claim(f.former.id);
  await deliverClaimedEmail(c, send);
  await deliverClaimedEmail(c, send);
  expect(send.send).toHaveBeenCalledTimes(1);
  expect((send.send as any).mock.calls[0][0].to).toBe(f.a.former);
  expect((await state(c.id)).status).toBe("accepted");
});
it("checks suppression against the former mailbox while leaving the current delivery eligible", async () => {
  const f = await fixture(),
    old = transport(),
    current = transport();
  await pool.query(
    "insert into private.email_suppressions(email,reason) values($1,'synthetic_bounce')",
    [f.a.former],
  );
  await deliverClaimedEmail(await claim(f.former.id), old);
  await deliverClaimedEmail(await claim(f.primary.id), current);
  expect(old.send).not.toHaveBeenCalled();
  expect((await state(f.former.id)).status).toBe("suppressed");
  expect(current.send).toHaveBeenCalledTimes(1);
  expect((current.send as any).mock.calls[0][0].to).toBe(f.a.email);
});
it("retries preflight failure without losing the former destination or duplicating an accepted send", async () => {
  const f = await fixture(),
    t = transport();
  t.prepare = vi
    .fn()
    .mockRejectedValueOnce(new EmailTransportError("retryable"))
    .mockResolvedValue(undefined);
  await deliverClaimedEmail(await claim(f.former.id), t);
  expect(t.send).not.toHaveBeenCalled();
  expect((await state(f.former.id)).status).toBe("queued");
  const c = await claim(f.former.id);
  await deliverClaimedEmail(c, t);
  await deliverClaimedEmail(c, t);
  expect(t.send).toHaveBeenCalledTimes(1);
  expect((await state(f.former.id)).smtp_recipient).toBe(f.a.former);
});
it("suppresses a notice that expires during provider preparation", async () => {
  const f = await fixture(1),
    t = transport();
  t.prepare = async () => {
    await expiry(f.e.id);
  };
  await deliverClaimedEmail(await claim(f.former.id), t);
  expect(t.send).not.toHaveBeenCalled();
  expect((await state(f.former.id)).status).toBe("suppressed");
  expect((await state(f.former.id)).smtp_recipient).toBeNull();
});
it("rechecks database time after waiting for the receipt lock at the send boundary", async () => {
  const f = await fixture(2),
    t = transport(),
    db = await pool.connect(),
    c = await claim(f.former.id);
  await db.query("begin");
  await db.query(
    "select event_id from private.email_change_notices where event_id=$1 for update",
    [f.e.id],
  );
  const running = deliverClaimedEmail(c, t);
  try {
    await expect
      .poll(
        async () =>
          Number(
            (
              await one(
                pool,
                "select count(*) n from pg_stat_activity where state='active' and wait_event_type='Lock' and query like '%private.lock_former_email_notice%'",
              )
            )?.n,
          ),
        { timeout: 1500, interval: 25 },
      )
      .toBeGreaterThan(0);
    await expiry(f.e.id);
  } finally {
    await db.query("rollback");
    db.release();
    await running;
  }
  expect(t.send).not.toHaveBeenCalled();
  expect((await state(c.id)).status).toBe("suppressed");
});
it("purges expired private recipient and provider evidence while retaining generic outcomes", async () => {
  const f = await fixture(1),
    t: EmailTransport = {
      kind: "ses",
      scope: JSON.stringify(["eu-west-1","123456789012","offline-former-notice","pitchsidephysio.ie"]),
      send: vi.fn(async () => ({ messageId: "former-notice-provider-id" })),
    };
  await deliverClaimedEmail(await claim(f.former.id), t);
  expect((await state(f.former.id)).status).toBe("accepted");
  expect(
    await rows(
      pool,
      "select id from private.email_provider_attempts where delivery_id=$1",
      [f.former.id],
    ),
  ).toHaveLength(1);
  await expiry(f.e.id);
  await purgeEmailChangeAddresses();
  const d = await state(f.former.id),
    r = await one(
      pool,
      "select * from private.email_change_notices where event_id=$1",
      [f.e.id],
    );
  expect(r.former_email).toBeNull();
  expect(r.purged_at).toBeTruthy();
  expect(d).toMatchObject({
    status: "accepted",
    smtp_recipient: null,
    smtp_message_id: null,
    smtp_content_hash: null,
    email_attempt_token: null,
  });
  expect(
    await rows(
      pool,
      "select id from private.email_provider_attempts where delivery_id=$1",
      [d.id],
    ),
  ).toHaveLength(0);
  expect(await formerEmailContext(pool, f.e.id, f.a.id)).toBeNull();
  await transaction((db) => fanoutEventBatch(db, [f.e]));
  expect(
    await rows(
      pool,
      "select id from private.deliveries where user_id=$1 and channel='email'",
      [f.a.id],
    ),
  ).toHaveLength(2);
  expect((await state(f.primary.id)).status).toBe("queued");
});
it("denies browser receipt access and runtime destination writes, arbitrary purposes and cross-account context", async () => {
  const f = await fixture(),
    b = await account();
  expect(await formerEmailContext(pool, f.e.id, b.id)).toBeNull();
  for (const role of ["anon", "authenticated", "pitchside_api"]) {
    const rights = await one(
      pool,
      "select has_table_privilege($1,'private.email_change_notices','SELECT') readable,has_table_privilege($1,'private.email_change_notices','INSERT') insertable,has_table_privilege($1,'private.email_change_notices','UPDATE') writable,has_function_privilege($1,'private.purge_email_change_addresses()','EXECUTE') purge,has_function_privilege($1,'private.lock_former_email_notice(uuid,uuid)','EXECUTE') receipt_lock",
      [role],
    );
    expect(rights).toEqual({
      readable: role === "pitchside_api",
      insertable: false,
      writable: false,
      purge: role === "pitchside_api",
      receipt_lock: role === "pitchside_api",
    });
  }
  await expect(
    pool.query(
      "update private.deliveries set delivery_role='primary' where id=$1",
      [f.former.id],
    ),
  ).rejects.toThrow("purpose cannot change");
  await expect(
    pool.query("update private.deliveries set user_id=$2 where id=$1", [
      f.former.id,
      b.id,
    ]),
  ).rejects.toThrow("matching identity notice");
});

it("rolls back the identity, sessions and security event if the former-address receipt cannot commit", async () => {
  const a = await account(),
    db = await pool.connect();
  const login = await createAuthClient().auth.signInWithPassword({
    email: a.email,
    password: "NoticeSynthetic!2026",
  });
  expect(login.error).toBeNull();
  try {
    await db.query("begin");
    await db.query("set local lock_timeout='2s'");
    await db.query(
      `alter table private.email_change_notices add constraint qa_former_notice_failure check(user_id is distinct from '${a.id}'::uuid) not valid`,
    );
    await expect(
      db.query("update auth.users set email=$2 where id=$1", [a.id, a.former]),
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await db.query("rollback");
    db.release();
  }
  expect(
    (await one(pool, "select email from public.profiles where id=$1", [a.id]))
      .email,
  ).toBe(a.email);
  expect(
    (await one(pool, "select email from auth.users where id=$1", [a.id])).email,
  ).toBe(a.email);
  expect(
    await rows(pool, "select id from private.outbox where resource_id=$1", [
      a.id,
    ]),
  ).toHaveLength(0);
  expect(
    await rows(
      pool,
      "select event_id from private.email_change_notices where user_id=$1",
      [a.id],
    ),
  ).toHaveLength(0);
  expect(
    await rows(pool, "select id from private.audit where resource_id=$1", [
      a.id,
    ]),
  ).toHaveLength(0);
  expect(
    await activeSession(login.data.session!.access_token, a.id),
  ).not.toBeNull();
});

it("does not send a security notice to a previously unverified mailbox", async () => {
  const a = await account();
  await transaction(async (db) => {
    await db.query(
      "update auth.users set email_confirmed_at=null where id=$1",
      [a.id],
    );
    await db.query(
      "update auth.users set email=$2,email_confirmed_at=now() where id=$1",
      [a.id, a.former],
    );
    const e = await one(
      db,
      "select * from private.outbox where resource_id=$1 and event_type='auth.email_changed'",
      [a.id],
    );
    await fanoutEventBatch(db, [e]);
    await db.query(
      "update private.deliveries set next_attempt_at=now()+interval '1 hour' where user_id=$1",
      [a.id],
    );
  });
  expect(
    await rows(
      pool,
      "select event_id from private.email_change_notices where user_id=$1",
      [a.id],
    ),
  ).toHaveLength(0);
  expect(
    await rows(
      pool,
      "select id from private.deliveries where user_id=$1 and delivery_role='former_email'",
      [a.id],
    ),
  ).toHaveLength(0);
});

async function closeAccount(a: Awaited<ReturnType<typeof account>>) {
  const token = randomUUID();
  const r = await transaction(async (db) => {
    const request = await one(
      db,
      "insert into private.deletion_requests(user_id,status,retention_policy) values($1,'closing','local-provisional-v1') returning id",
      [a.id],
    );
    await db.query(
      "insert into private.account_closures(request_id,user_id,receipt_email,status,attempts,claim_token,lease_expires_at) values($1,$2,$3,'running',1,$4,clock_timestamp()+interval '60 seconds')",
      [request.id, a.id, a.email, token],
    );
    await db.query("select private.freeze_closing_account($1,$2)", [
      request.id,
      a.id,
    ]);
    return request;
  });
  expect((await authAdmin.auth.admin.deleteUser(a.id, true)).error).toBeNull();
  await transaction(async (db) => {
    await db.query(
      "update private.account_closures set storage_completed_at=now(),auth_completed_at=now() where request_id=$1",
      [r.id],
    );
    expect(
      (
        await one(db, "select private.finish_account_closure($1,$2) done", [
          r.id,
          token,
        ])
      ).done,
    ).toBe(true);
  });
  expect(
    (
      await one(pool, "select account_state from public.profiles where id=$1", [
        a.id,
      ])
    ).account_state,
  ).toBe("closed");
}
for (const timing of ["before", "after"])
  it(`preserves only the former-mailbox security notice when fanout is ${timing} account closure`, async () => {
    // A delayed fanout must start unprocessed. Deleting an already projected
    // notification is not a replay: its durable recipient cursor survives.
    const f = await fixture(3600, false, timing === "before"),
      t = transport();
    await closeAccount(f.a);
    const fresh = await one(pool, "select * from private.outbox where id=$1", [
      f.e.id,
    ]);
    expect(fresh.recipient_ids).toEqual([f.a.id]);
    await transaction(async (db) => {
      await fanoutEventBatch(db, [fresh]);
      await db.query(
        "update private.deliveries set next_attempt_at=now()+interval '1 hour' where user_id=$1",
        [f.a.id],
      );
    });
    const ds = await rows(
      pool,
      "select * from private.deliveries where user_id=$1",
      [f.a.id],
    );
    expect(ds).toHaveLength(1);
    expect(ds[0].delivery_role).toBe("former_email");
    await deliverClaimedEmail(await claim(ds[0].id), t);
    expect(t.send).toHaveBeenCalledTimes(1);
    expect((t.send as any).mock.calls[0][0].to).toBe(f.a.former);
    expect((await state(ds[0].id)).status).toBe("accepted");
    expect(
      (
        await one(
          pool,
          "select retention_report from private.account_closures where user_id=$1",
          [f.a.id],
        )
      ).retention_report.unexpired_email_security_notices,
    ).toBe(1);
  });
it("does not preserve or recreate an expired former-address notice during closure", async () => {
  const f = await fixture(1);
  await expiry(f.e.id);
  expect((await one(pool, "select expires_at<=clock_timestamp() expired from private.email_change_notices where event_id=$1", [f.e.id]))?.expired).toBe(true);
  await closeAccount(f.a);
  const e = await one(pool, "select * from private.outbox where id=$1", [
    f.e.id,
  ]);
  expect(e.recipient_ids).toEqual([]);
  await transaction((db) => fanoutEventBatch(db, [e]));
  expect(
    await rows(pool, "select id from private.deliveries where user_id=$1", [
      f.a.id,
    ]),
  ).toHaveLength(0);
});
it("labels the former-address purpose in administrator delivery results without exposing the mailbox", async () => {
  const f = await fixture();
  const page = await readAdminQueue("deliveries", {
    filter: "queued",
    q: f.former.id,
  });
  const row = page.items.find((x: any) => x.id === f.former.id);
  expect(row).toMatchObject({
    delivery_role: "former_email",
    title: "Email change security notice (former address)",
  });
  expect(JSON.stringify(row)).not.toContain(f.a.former);
  expect(JSON.stringify(row)).not.toContain(f.a.email);
});

it("locks the former-address receipt using the actual restricted runtime role without destination write privileges", async () => {
  const f = await fixture();
  const runtime = new pg.Pool({
    connectionString: parse(fs.readFileSync(".env.local")).DATABASE_URL,
    max: 1,
  });
  const db = await runtime.connect();
  try {
    await db.query("begin");
    expect((await one(db, "select current_user role")).role).toBe(
      "pitchside_api",
    );
    expect((await formerEmailContext(db, f.e.id, f.a.id, true))?.email).toBe(
      f.a.former,
    );
  } finally {
    await db.query("rollback");
    db.release();
    await runtime.end();
  }
  // Let only the running API worker claim/send this due delivery. The test
  // process performs no administrative delivery call in this acceptance path.
  await pool.query(
    "update private.deliveries set next_attempt_at=clock_timestamp() where id=$1",
    [f.former.id],
  );
  await expect
    .poll(async () => (await state(f.former.id)).status, {
      timeout: 10000,
      interval: 100,
    })
    .toBe("accepted");
  const d = await state(f.former.id);
  expect(d.smtp_recipient).toBe(f.a.former);
  const capture = await findLocalCapture(d);
  expect(capture.outcome).toBe("matched");
  if (capture.outcome === "matched") captures.add(capture.capture_id);
});
