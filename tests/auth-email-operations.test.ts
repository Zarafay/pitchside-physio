import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  reviewAuthEmail,
  monitorAuthEmail,
  observeAuthEmail,
} from "../apps/api/src/auth-email-operations.ts";
import { readAdminQueue } from "../apps/api/src/admin-queues.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import {
  authEmailActions,
  authEmailExplanation,
} from "@pitchside/contracts/use-auth-email-operations";
import { incidentPresentation } from "@pitchside/contracts/incident-presentation";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";

let f: RefundFixture;
const runtime = runtimePool(),
  users: string[] = [],
  jobs: string[] = [],
  deliveries: string[] = [];
let initialGlobal: string[] = [];
beforeAll(async () => {
  initialGlobal = (
    await rows(
      pool,
      "select id from private.operational_incidents where source_key='auth-email:local'",
    )
  ).map((x) => x.id);
  f = await createRefundFixture();
}, 30000);
afterAll(async () => {
  await pool.query(
    "delete from private.auth_email_jobs where id=any($1::uuid[])",
    [jobs],
  );
  await pool.query("delete from auth.users where id=any($1::uuid[])", [users]);
  await monitorAuthEmail();
  const incidents = (
    await rows(
      pool,
      "select id from private.operational_incidents where source_key=any($1::text[]) or(source_key='auth-email:local' and not(id=any($2::uuid[])))",
      [jobs.map((id) => "auth-email:" + id), initialGlobal],
    )
  ).map((x) => x.id);
  await cleanupRefundFixture(f, { resources: [...deliveries, ...incidents] });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [incidents],
  );
  await runtime.end();
  await pool.end();
}, 30000);
const session = () =>
  JSON.parse(
    Buffer.from(f.people.admin.token.split(".")[1], "base64url").toString(),
  ).session_id;
const command = (row: any, action = "close", extra: any = {}) => ({
  request_id: randomUUID(),
  action,
  expected_revision: row.revision,
  reason: "Synthetic operations review without personal information",
  ...extra,
});
const state = async (id: string) =>
  (await readAdminQueue("auth_email", { filter: "all", q: id })).items[0];
async function fixture(status = "failed", count = 1) {
  const uid = randomUUID(),
    hash = createHash("sha256").update(uid).digest("hex");
  users.push(uid);
  await transaction(async (db) => {
    await db.query(
      "insert into auth.users(id,email,aud,role) values($1,$2,'authenticated','authenticated')",
      [uid, "auth-ops-" + uid + "@example.test"],
    );
    await db.query("select private.enqueue_auth_email($1)", [
      {
        user: {
          id: uid,
          email: "auth-ops-" + uid + "@example.test",
          new_email: "new-" + uid + "@example.test",
        },
        email_data: {
          email_action_type: count === 2 ? "email_change" : "signup",
          token: "123456",
          token_new: "654321",
          token_hash: hash,
          token_hash_new: hash,
          redirect_to: "http://localhost:3008/auth/callback",
        },
      },
    ]);
    await db.query(
      "update auth.users set confirmation_token=$2,email_change_token_current=$2,email_change_token_new=$2,email_change=$3 where id=$1",
      [uid, hash, "new-" + uid + "@example.test"],
    );
    await db.query(
      "update private.auth_email_jobs set provider_scope='auth-operations-offline',next_attempt_at=clock_timestamp()+interval '5 minutes' where user_id=$1",
      [uid],
    );
    if (status !== "queued")
      await db.query(
        "update private.auth_email_deliveries d set status=$2,ciphertext=null,binding_digest=null,error_code=case when $2='failed' then 'invalid_payload' when $2='ambiguous' then 'acceptance_uncertain' else null end from private.auth_email_jobs j where j.id=d.job_id and j.user_id=$1",
        [uid, status],
      );
  });
  const j = await one(
    pool,
    "select id from private.auth_email_jobs where user_id=$1",
    [uid],
  );
  jobs.push(j.id);
  const ds = await rows(
    pool,
    "select id from private.auth_email_deliveries where job_id=$1 order by ordinal",
    [j.id],
  );
  deliveries.push(...ds.map((x) => x.id));
  return {
    uid,
    jid: j.id,
    row: await state(ds[0].id),
    ids: ds.map((x) => x.id),
  };
}
async function api(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      ...(who ? { authorization: "Bearer " + f.people[who].token } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
const run = (row: any, body: any, db: any = runtime) =>
  reviewAuthEmail(db, row.id, f.people.admin.id, session(), body);

it("requires live full-admin MFA before parsing queue or mutation requests", async () => {
  const x = await fixture();
  for (const who of ["", "requester", "practitioner", "password"]) {
    expect((await api("/admin/auth-email/not-a-uuid", {}, who)).status).toBe(
      who ? 403 : 401,
    );
    expect((await api("/admin/queues/auth_email", undefined, who)).status).toBe(
      who ? 403 : 401,
    );
  }
  const body = command(x.row);
  const r = await api("/admin/auth-email/" + x.row.id, body);
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  expect(r.data).toMatchObject({ outcome: "closed", replayed: false });
  expect((await api("/admin/auth-email/" + x.row.id, body)).data.replayed).toBe(
    true,
  );
  expect(await state(x.row.id)).toMatchObject({ status: "failed" });
});

it("returns only fixed diagnostic fields and never credential, mailbox or transport secrets", async () => {
  const x = await fixture("queued", 2);
  const r = await api("/admin/queues/auth_email?filter=all&q=" + x.jid);
  expect(r.status).toBe(200);
  expect(r.data.items).toHaveLength(2);
  for (const row of r.data.items) {
    expect(Object.keys(row).sort()).toEqual(
      [
        "id",
        "job_id",
        "action",
        "ordinal",
        "status",
        "attempts",
        "error_code",
        "invalidated_reason",
        "feedback_status",
        "feedback_at",
        "provider",
        "created_at",
        "expires_at",
        "next_attempt_at",
        "lease_expires_at",
        "send_started_at",
        "ops_closed_at",
        "revision",
        "expedite_count",
        "can_expedite",
      ].sort(),
    );
  }
  for (const secret of [
    "example.test",
    "123456",
    "654321",
    "auth-operations-offline",
    "ciphertext",
    "token",
    "digest",
    "key_id",
    "user_id",
  ])
    expect(JSON.stringify(r.data)).not.toContain(secret);
});

it("advances the group once, preserves failure attempts and expiry, and exact-replays one audit receipt", async () => {
  const x = await fixture("queued", 2),
    body = command(x.row, "expedite");
  const before = await one(
    pool,
    "select * from private.auth_email_jobs where id=$1",
    [x.jid],
  );
  const result = await run(x.row, body);
  expect(result.outcome).toBe("expedited");
  const j = await one(
    pool,
    "select * from private.auth_email_jobs where id=$1",
    [x.jid],
  );
  expect(j.next_attempt_at.getTime()).toBeLessThan(
    before.next_attempt_at.getTime(),
  );
  expect(j.expires_at).toEqual(before.expires_at);
  expect(j.ops_expedite_count).toBe(1);
  expect(
    await rows(
      pool,
      "select attempts,status from private.auth_email_deliveries where job_id=$1",
      [x.jid],
    ),
  ).toEqual([
    { attempts: 0, status: "queued" },
    { attempts: 0, status: "queued" },
  ]);
  expect((await run(x.row, body)).replayed).toBe(true);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.audit where resource_id=$1 and event='auth_email.reviewed'",
        [x.row.id],
      )
    ).n,
  ).toBe(1);
  await expect(
    run(x.row, { ...body, reason: "Another changed command reason" }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    run(x.row, { ...body, request_id: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
});

it("limits earlier group checks to two without reopening terminal or already due mail", async () => {
  const x = await fixture("queued");
  for (let i = 0; i < 2; i++) {
    const row = await state(x.row.id);
    await run(row, command(row, "expedite"));
    await pool.query(
      "update private.auth_email_jobs set next_attempt_at=clock_timestamp()+interval '5 minutes' where id=$1",
      [x.jid],
    );
  }
  const row = await state(x.row.id);
  expect(row.can_expedite).toBe(false);
  await expect(run(row, command(row, "expedite"))).rejects.toMatchObject({
    status: 409,
  });
  for (const status of [
    "failed",
    "ambiguous",
    "accepted",
    "expired",
    "superseded",
    "suppressed",
  ]) {
    const y = await fixture(status);
    await expect(run(y.row, command(y.row, "expedite"))).rejects.toMatchObject({
      status: 409,
    });
  }
  const y = await fixture("queued");
  await pool.query(
    "update private.auth_email_jobs set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",
    [y.jid],
  );
  const current = await state(y.row.id);
  await expect(
    run(current, command(current, "expedite")),
  ).rejects.toMatchObject({ status: 409 });
});

it("fences stale views after worker claims, account invalidation and group member changes", async () => {
  const x = await fixture("queued");
  await pool.query(
    "update private.auth_email_jobs set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",
    [x.jid],
  );
  const before = await state(x.row.id);
  await runtime.query(
    "select private.claim_auth_email('mailpit','auth-operations-offline',$1)",
    [x.jid],
  );
  await expect(run(before, command(before, "expedite"))).rejects.toMatchObject({
    status: 409,
  });
  const y = await fixture("queued", 2),
    old = y.row;
  await pool.query(
    "update auth.users set email_change_token_new='' where id=$1",
    [y.uid],
  );
  expect((await state(y.ids[1])).status).toBe("suppressed");
  await expect(run(old, command(old, "expedite"))).rejects.toMatchObject({
    status: 409,
  });
});

it("does not expedite expired, banned or ineligible queued credentials", async () => {
  const x = await fixture("queued");
  await pool.query(
    "update private.auth_email_jobs set created_at=clock_timestamp()-interval '2 hours',expires_at=clock_timestamp()-interval '1 hour' where id=$1",
    [x.jid],
  );
  let row = await state(x.row.id);
  await expect(run(row, command(row, "expedite"))).rejects.toMatchObject({
    status: 409,
  });
  const y = await fixture("queued");
  await pool.query(
    "update auth.users set banned_until=clock_timestamp()+interval '1 hour' where id=$1",
    [y.uid],
  );
  row = await state(y.row.id);
  expect(row.status).toBe("suppressed");
  await expect(run(row, command(row, "expedite"))).rejects.toMatchObject({
    status: 409,
  });
});

it("checks authority inside SQL even when a caller supplies an administrator identity", async () => {
  const x = await fixture();
  await expect(
    reviewAuthEmail(
      runtime,
      x.row.id,
      f.people.admin.id,
      randomUUID(),
      command(x.row),
    ),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    reviewAuthEmail(
      runtime,
      x.row.id,
      f.people.requester.id,
      session(),
      command(x.row),
    ),
  ).rejects.toMatchObject({ status: 403 });
  await transaction(async (db) => {
    await db.query("update public.profiles set is_admin=false where id=$1", [
      f.people.admin.id,
    ]);
    await expect(
      reviewAuthEmail(
        db,
        x.row.id,
        f.people.admin.id,
        session(),
        command(x.row),
      ),
    ).rejects.toMatchObject({ status: 403 });
    // SQL failure aborts this disposable transaction; its authority change rolls back.
    await db.query("rollback");
  });
  expect(
    (
      await one(pool, "select is_admin from public.profiles where id=$1", [
        f.people.admin.id,
      ])
    ).is_admin,
  ).toBe(true);
});

it("keeps raw writes and privileged helpers unavailable to runtime and browser roles", async () => {
  for (const sql of [
    "update private.auth_email_jobs set ops_expedite_count=0",
    "update private.auth_email_deliveries set ops_closed_at=null",
    "delete from private.auth_email_operations",
  ])
    await expect(runtime.query(sql)).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated", "supabase_auth_admin"]) {
    const r = await one(
      pool,
      "select has_function_privilege($1,'private.review_auth_email(uuid,uuid,uuid,uuid,text,integer,text)','EXECUTE') allowed",
      [role],
    );
    expect(r.allowed).toBe(false);
  }
});

it("serializes concurrent same-view actions into one mutation", async () => {
  const x = await fixture("ambiguous");
  const results = await Promise.allSettled([
    run(x.row, command(x.row)),
    run(x.row, command(x.row)),
  ]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((x) => x.status === "rejected")).toHaveLength(1);
  expect((await state(x.row.id)).status).toBe("ambiguous");
  expect(
    await one(
      pool,
      "select ciphertext,binding_digest from private.auth_email_deliveries where id=$1",
      [x.row.id],
    ),
  ).toEqual({ ciphertext: null, binding_digest: null });
});

it("paginates 111 tied-timestamp records without omissions or duplicates and binds cursors", async () => {
  const x = await fixture("failed"),
    prefix = randomUUID().slice(0, 8);
  await pool.query(
    "insert into private.auth_email_jobs(id,user_id,action,request_digest,key_id,provider,provider_scope,created_at,expires_at) select ($2||'-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'signup',extensions.digest($2||n,'sha256'),key_id,'mailpit','auth-operations-offline','2020-01-01'::timestamptz+(n/3)*interval '1 microsecond',clock_timestamp()+interval '5 minutes' from private.auth_email_settings cross join generate_series(1,111)n",
    [x.uid, prefix],
  );
  const js = (
    await rows(
      pool,
      "select id from private.auth_email_jobs where user_id=$1 and id<>$2",
      [x.uid, x.jid],
    )
  ).map((x) => x.id);
  jobs.push(...js);
  await pool.query(
    "insert into private.auth_email_deliveries(id,job_id,ordinal,status) select gen_random_uuid(),id,0,'failed' from private.auth_email_jobs where id=any($1::uuid[])",
    [js],
  );
  const ds = (
    await rows(
      pool,
      "select id from private.auth_email_deliveries where job_id=any($1::uuid[])",
      [js],
    )
  ).map((x) => x.id);
  deliveries.push(...ds);
  const get = async (extra: any = {}) =>
    readAdminQueue("auth_email", { q: prefix, ...extra });
  const first = await get(),
    second = await get({ after: first.next_cursor });
  expect(first.total).toBe(111);
  expect(
    (await get({ before: second.previous_cursor })).items.map((x) => x.id),
  ).toEqual(first.items.map((x) => x.id));
  const seen: string[] = [];
  let page = first;
  for (let i = 0; i < 10; i++) {
    seen.push(...page.items.map((x) => x.id));
    if (!page.next_cursor) break;
    page = await get({ after: page.next_cursor });
  }
  expect(seen).toHaveLength(111);
  expect(new Set(seen).size).toBe(111);
  await expect(
    get({ filter: "all", after: first.next_cursor }),
  ).rejects.toMatchObject({ status: 400 });
});

it("opens an Auth incident with in-app/email evidence and closes monitoring without asserting delivery", async () => {
  const x = await fixture("ambiguous");
  const ids = await monitorAuthEmail(x.jid);
  expect(ids).toHaveLength(1);
  const incident = await one(
    pool,
    "select * from private.operational_incidents where id=$1",
    [ids[0]],
  );
  expect(incident).toMatchObject({
    component: "auth_email",
    kind: "ops.email_blocked",
    status: "open",
  });
  const event = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='ops.email_blocked' order by created_at desc limit 1",
    [ids[0]],
  );
  expect(event).toBeTruthy();
  await waitForNotificationCapture(event.id, f.people.admin.id);
  const current = await state(x.row.id);
  await run(current, command(current));
  await monitorAuthEmail(x.jid);
  const recovered = await one(
    pool,
    "select * from private.operational_incidents where id=$1",
    [ids[0]],
  );
  expect(recovered.status).toBe("recovered");
  expect(incidentPresentation(recovered).recovery).toContain(
    "does not confirm delivery",
  );
  expect((await state(x.row.id)).status).toBe("ambiguous");
}, 30000);

it("shows only eligible controls and explains that acceptance and review closure are not delivery", () => {
  expect(authEmailActions({ status: "ambiguous" })).toEqual(["close"]);
  expect(authEmailActions({ status: "failed", ops_closed_at: "now" })).toEqual(
    [],
  );
  expect(
    authEmailActions({
      status: "queued",
      can_expedite: true,
      expires_at: "2000-01-01",
    }),
  ).toEqual([]);
  expect(authEmailExplanation({ status: "accepted" })).toContain(
    "not confirmed",
  );
});

it.each(["revoked", "expired"])(
  "rechecks a %s MFA session after waiting for the worker's job lock",
  async (mode) => {
    const x = await fixture("queued"),
      lock = await pool.connect(),
      client = await runtime.connect();
    const sid = session();
    try {
      await lock.query("begin");
      await lock.query(
        "select id from private.auth_email_jobs where id=$1 for update",
        [x.jid],
      );
      if (mode === "expired")
        await pool.query(
          "update auth.sessions set not_after=clock_timestamp()+interval '2 seconds' where id=$1",
          [sid],
        );
      const pid = (await client.query("select pg_backend_pid() pid")).rows[0]
        .pid;
      const pending = reviewAuthEmail(
        client,
        x.row.id,
        f.people.admin.id,
        sid,
        command(x.row, "expedite"),
      ).then(
        (value) => ({ value, error: null as any }),
        (error) => ({ value: null, error }),
      );
      await expect
        .poll(
          async () =>
            Number(
              (
                await one(pool, "select cardinality(pg_blocking_pids($1)) n", [
                  pid,
                ])
              ).n,
            ),
          { timeout: 5000 },
        )
        .toBeGreaterThan(0);
      if (mode === "revoked")
        await pool.query(
          "update auth.sessions set not_after=clock_timestamp()-interval '1 hour' where id=$1",
          [sid],
        );
      else
        await expect
          .poll(
            async () =>
              Boolean(
                (
                  await one(
                    pool,
                    "select not_after<=clock_timestamp() expired from auth.sessions where id=$1",
                    [sid],
                  )
                ).expired,
              ),
            { timeout: 4000 },
          )
          .toBe(true);
      await lock.query("commit");
      expect((await pending).error).toMatchObject({ status: 403 });
      expect((await state(x.row.id)).expedite_count).toBe(0);
    } finally {
      await lock.query("rollback");
      await pool.query("update auth.sessions set not_after=null where id=$1", [
        sid,
      ]);
      lock.release();
      client.release();
    }
  },
);

it("rolls back a review and its audit receipt together", async () => {
  const x = await fixture(),
    body = command(x.row),
    client = await runtime.connect();
  try {
    await client.query("begin");
    expect((await run(x.row, body, client)).outcome).toBe("closed");
    await client.query("rollback");
    expect((await state(x.row.id)).ops_closed_at).toBeNull();
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.auth_email_operations where request_id=$1",
          [body.request_id],
        )
      ).n,
    ).toBe(0);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.audit where resource_id=$1 and event='auth_email.reviewed'",
          [x.row.id],
        )
      ).n,
    ).toBe(0);
  } finally {
    await client.query("rollback");
    client.release();
  }
});

it("requires the database revision after a committed credential invalidation and preserves eligibility after rollback", async () => {
  for (const commit of [true, false]) {
    const x = await fixture("queued"),
      lock = await pool.connect(),
      client = await runtime.connect();
    try {
      await lock.query("begin");
      await lock.query(
        "update auth.users set confirmation_token='replacement-for-race-check-'||id::text where id=$1",
        [x.uid],
      );
      await lock.query("set constraints all immediate");
      const pid = (await client.query("select pg_backend_pid() pid")).rows[0]
        .pid;
      const pending = reviewAuthEmail(
        client,
        x.row.id,
        f.people.admin.id,
        session(),
        command(x.row, "expedite"),
      ).then(
        (value) => ({ value, error: null as any }),
        (error) => ({ value: null, error }),
      );
      await expect
        .poll(
          async () =>
            Number(
              (
                await one(pool, "select cardinality(pg_blocking_pids($1)) n", [
                  pid,
                ])
              ).n,
            ),
          { timeout: 5000 },
        )
        .toBeGreaterThan(0);
      await lock.query(commit ? "commit" : "rollback");
      const result = await pending;
      if (commit) {
        expect(result.error).toMatchObject({ status: 409 });
        expect((await state(x.row.id)).status).toBe("suppressed");
      } else expect(result.value?.outcome).toBe("expedited");
    } finally {
      await lock.query("rollback");
      lock.release();
      client.release();
    }
  }
});
it("lists bounced accepted Auth mail for review and emits an administrator alert", async () => {
  const x = await fixture("accepted");
  await pool.query(
    "update private.auth_email_deliveries set feedback_status='bounced',feedback_at=clock_timestamp() where id=$1",
    [x.row.id],
  );
  const q = await api("/admin/queues/auth_email?filter=attention&q=" + x.jid);
  expect(q.status).toBe(200);
  expect(q.data.items).toHaveLength(1);
  expect(q.data.items[0]).toMatchObject({
    status: "accepted",
    feedback_status: "bounced",
  });
  expect(authEmailActions(q.data.items[0])).toEqual(["close"]);
  const ids = await monitorAuthEmail(x.jid);
  expect(ids).toHaveLength(1);
  const event = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='ops.email_blocked' order by created_at desc limit 1",
    [ids[0]],
  );
  await waitForNotificationCapture(event.id, f.people.admin.id);
  const current = await state(x.row.id);
  expect(
    (await api("/admin/auth-email/" + x.row.id, command(current))).status,
  ).toBe(200);
  expect(await state(x.row.id)).toMatchObject({
    status: "accepted",
    feedback_status: "bounced",
  });
  expect(
    (await api("/admin/queues/auth_email?filter=attention&q=" + x.jid)).data
      .items,
  ).toHaveLength(0);
  await monitorAuthEmail(x.jid);
  expect(
    (
      await one(
        pool,
        "select status from private.operational_incidents where id=$1",
        [ids[0]],
      )
    ).status,
  ).toBe("recovered");
}, 30000);
