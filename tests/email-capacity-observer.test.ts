import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { randomUUID, randomInt } from "node:crypto";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse } from "dotenv";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createEmailCapacityObserver,
  createEmailCapacityRuntime,
  type EmailCapacitySource,
} from "../apps/api/src/email-capacity-observer.ts";
import { configureEmailCapacityPolicy } from "../apps/api/src/email-capacity-policy.ts";
import { claimNextEmail, deliverClaimedEmail } from "../apps/api/src/events.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";

const accounts: string[] = [],
  clients: { close(): void }[] = [];
const runtime = runtimePool();
let f: RefundFixture;
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  clients.forEach((c) => c.close());
  // Disable under the same policy lock before collecting incident resources.
  await pool.query(
    "update private.email_capacity_limits set enabled=false where account_id=any($1::text[])",
    [accounts],
  );
  const incidents = (
    await rows(
      pool,
      `select i.id from private.operational_incidents i join private.email_capacity_limits p
    on i.source_key in ('email-capacity:'||p.id||':availability','email-capacity:'||p.id||':observer')
    where p.account_id=any($1::text[])`,
      [accounts],
    )
  ).map((x) => x.id);
  await cleanupRefundFixture(f, { resources: incidents });
  await pool.query(
    "delete from private.operational_incidents where id=any($1::uuid[])",
    [incidents],
  );
  await pool.query(
    "delete from private.email_capacity_admissions where account_id=any($1::text[])",
    [accounts],
  );
  await pool.query(
    "delete from private.email_capacity_limits where account_id=any($1::text[])",
    [accounts],
  );
  await runtime.end();
  await pool.end();
});
async function setup(enabled = true) {
  const config = {
    accountId: String(randomInt(100000000000, 999999999999)),
    region: "eu-west-1",
    observerRole: "quota-observer",
  };
  accounts.push(config.accountId);
  const policy = {
    ...config,
    enabled,
    maxPerSecond: 10,
    maxPerDay: 20,
    authReservedSecond: 2,
    essentialReservedSecond: 2,
    authReservedDay: 2,
    essentialReservedDay: 3,
    refreshSeconds: 30,
    freshnessSeconds: 90,
  };
  await transaction((db) => configureEmailCapacityPolicy(db, policy));
  return { config, policy };
}
const state = (s: EmailCapacitySource) =>
  one(
    pool,
    "select * from private.email_capacity_limits where account_id=$1 and region=$2",
    [s.accountId, s.region],
  );
const observer = (s: EmailCapacitySource) =>
  one(
    pool,
    "select * from private.email_capacity_observers where account_id=$1 and region=$2",
    [s.accountId, s.region],
  );
const due = (s: EmailCapacitySource) =>
  pool.query(
    "update private.email_capacity_observers set next_attempt_at=clock_timestamp()-interval '1 second' where account_id=$1 and region=$2",
    [s.accountId, s.region],
  );
const response = () => ({
  SendingEnabled: true,
  ProductionAccessEnabled: true,
  EnforcementStatus: "HEALTHY",
  SendQuota: { MaxSendRate: 100, Max24HourSend: 10000, SentLast24Hours: 0 },
});
function provider(
  s: EmailCapacitySource,
  options: {
    body?: any;
    identity?: string;
    account?: string;
    fail?: boolean;
    beforeQuota?: () => Promise<void>;
  } = {},
) {
  const calls: any[] = [];
  const offline = {
    credentials: {
      accessKeyId: "OFFLINE_TEST_KEY",
      secretAccessKey: "offline-synthetic-secret",
    },
    requestHandler: {
      handle: async (request: any) => {
        calls.push({
          host: request.hostname,
          path: request.path,
          method: request.method,
        });
        if (request.hostname.startsWith("sts."))
          return {
            response: {
              statusCode: 200,
              headers: { "content-type": "text/xml" },
              body: Buffer.from(
                `<GetCallerIdentityResponse><GetCallerIdentityResult><Account>${options.account || s.accountId}</Account><Arn>${options.identity || `arn:aws:sts::${s.accountId}:assumed-role/${s.observerRole}/offline-session`}</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>`,
              ),
            },
          };
        await options.beforeQuota?.();
        if (options.fail)
          throw Object.assign(
            new Error("PRIVATE provider payload must not persist"),
            { code: "ECONNRESET" },
          );
        return {
          response: {
            statusCode: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify(options.body ?? response())),
          },
        };
      },
    },
  };
  const client = createEmailCapacityObserver(s, offline);
  clients.push(client);
  return { client, calls, offline };
}
const admit = async (s: EmailCapacitySource) =>
  (
    await one(
      pool,
      "select private.reserve_email_capacity_internal($1,$2,'notification',$3,$4,'discovery') result",
      [s.accountId, s.region, randomUUID(), randomUUID()],
    )
  ).result;
const claim = async (s: EmailCapacitySource) =>
  (
    await one(
      runtime,
      "select private.claim_email_capacity_observation($1,$2,$3) c",
      [s.accountId, s.region, s.observerRole],
    )
  ).c;
const finish = async (s: EmailCapacitySource, c: any, rate = 100) =>
  (
    await one(
      runtime,
      "select private.finish_email_capacity_observation($1,$2,$3,$4,$5,'ok',$6,1000,0) applied",
      [s.accountId, s.region, s.observerRole, c.claim_token, c.revision, rate],
    )
  ).applied;

it("requires local interception and rejects caller-controlled endpoints or invalid scope", async () => {
  const { config } = await setup();
  expect(() => createEmailCapacityObserver(config)).toThrow("intercepted");
  expect(() =>
    createEmailCapacityObserver({
      ...config,
      endpoint: "https://unexpected.invalid",
    } as any),
  ).toThrow();
  expect(() =>
    createEmailCapacityObserver({ ...config, observerRole: "other/path" }),
  ).toThrow();
});

it("reads only verified account/region quota and applies it under the configured policy cap", async () => {
  const { config } = await setup(),
    p = provider(config);
  expect((await admit(config)).reason).toBe("quota_unavailable");
  expect(await p.client.refresh()).toBe("refreshed");
  expect(p.calls).toEqual([
    { host: "sts.eu-west-1.amazonaws.com", path: "/", method: "POST" },
    {
      host: "email.eu-west-1.amazonaws.com",
      path: "/v2/email/account",
      method: "GET",
    },
  ]);
  expect(await state(config)).toMatchObject({
    max_per_second: 10,
    max_per_day: "20",
    observed_max_second: "100",
    observed_max_day: "10000",
    observation_usable: true,
  });
  for (let i = 0; i < 6; i++)
    expect((await admit(config)).outcome).toBe("allowed");
  expect((await admit(config)).reason).toBe("rate");
  expect(await p.client.refresh()).toBe("idle");
  expect(p.calls).toHaveLength(2);
});

it("rejects wrong account, role, prefix and malformed assumed-role sessions before GetAccount", async () => {
  const { config } = await setup();
  for (const options of [
    { account: "111111111111" },
    {
      identity: `arn:aws:sts::${config.accountId}:assumed-role/quota-observer-extra/offline`,
    },
    { identity: `arn:aws:iam::${config.accountId}:role/quota-observer` },
    {
      identity: `arn:aws:sts::${config.accountId}:assumed-role/quota-observer/offline/extra`,
    },
  ]) {
    await due(config);
    const p = provider(config, options);
    expect(await p.client.refresh()).toBe("unavailable");
    expect(p.calls).toHaveLength(1);
    expect((await observer(config)).error_code).toBe("identity_mismatch");
    expect((await state(config)).observation_usable).toBe(false);
  }
});

it("invalidates on failure without relabeling old quota as fresh and recovers only after a valid read", async () => {
  const { config } = await setup(),
    good = provider(config);
  await good.client.refresh();
  const before = await state(config);
  await due(config);
  const bad = provider(config, { fail: true });
  expect(await bad.client.refresh()).toBe("unavailable");
  const after = await state(config);
  expect(after.observed_at).toEqual(before.observed_at);
  expect(after.valid_until).toEqual(before.valid_until);
  expect(after.observation_usable).toBe(false);
  expect((await admit(config)).reason).toBe("quota_unavailable");
  const o = await observer(config);
  expect(o).toMatchObject({
    consecutive_failures: 1,
    error_code: "unavailable",
    claim_token: null,
  });
  expect(JSON.stringify(o)).not.toContain("PRIVATE");
  await due(config);
  expect(await good.client.refresh()).toBe("refreshed");
  expect(await observer(config)).toMatchObject({
    consecutive_failures: 0,
    error_code: null,
  });
});

it("rejects incomplete, negative and unknown-status responses; disables sandbox or paused sending", async () => {
  const { config } = await setup();
  for (const body of [
    {},
    { ...response(), SendingEnabled: undefined },
    { ...response(), EnforcementStatus: "UNKNOWN" },
    {
      ...response(),
      SendQuota: { Max24HourSend: -2, MaxSendRate: 1, SentLast24Hours: 0 },
    },
  ]) {
    await due(config);
    expect(await provider(config, { body }).client.refresh()).toBe(
      "unavailable",
    );
    expect((await observer(config)).error_code).toBe("invalid_response");
  }
  for (const [fields, error] of [
    [{ SendingEnabled: false }, "sending_disabled"],
    [{ EnforcementStatus: "SHUTDOWN" }, "sending_disabled"],
    [{ ProductionAccessEnabled: false }, "sandbox"],
  ] as const) {
    await due(config);
    expect(
      await provider(config, {
        body: { ...response(), ...fields },
      }).client.refresh(),
    ).toBe("unavailable");
    expect((await observer(config)).error_code).toBe(error);
    expect((await admit(config)).reason).toBe("quota_unavailable");
  }
});

it("handles unlimited quota and conservative fractional rounding without exceeding policy", async () => {
  const { config } = await setup();
  expect(
    await provider(config, {
      body: {
        ...response(),
        SendQuota: {
          Max24HourSend: -1,
          MaxSendRate: 6.9,
          SentLast24Hours: 2.1,
        },
      },
    }).client.refresh(),
  ).toBe("refreshed");
  expect(await state(config)).toMatchObject({
    observed_max_second: "6",
    observed_max_day: "1000000000",
    observed_sent_day: "3",
    max_per_day: "20",
  });
  for (let i = 0; i < 2; i++)
    expect((await admit(config)).outcome).toBe("allowed");
  expect((await admit(config)).reason).toBe("rate");
});

it("applies reductions and provider daily usage immediately across configurations", async () => {
  const { config } = await setup();
  await provider(config).client.refresh();
  expect((await admit(config)).outcome).toBe("allowed");
  await due(config);
  await provider(config, {
    body: {
      ...response(),
      SendQuota: { Max24HourSend: 7, MaxSendRate: 100, SentLast24Hours: 2 },
    },
  }).client.refresh();
  expect((await admit(config)).reason).toBe("daily");
});

it("fences old, expired, duplicate and policy-rotated observations", async () => {
  const { config, policy } = await setup();
  const old = await claim(config);
  expect(old).not.toBeNull();
  expect(await claim(config)).toBeNull();
  await pool.query(
    "update private.email_capacity_observers set lease_expires_at=clock_timestamp()-interval '1 second' where account_id=$1",
    [config.accountId],
  );
  expect(await finish(config, old)).toBe(false);
  const fresh = await claim(config);
  expect(fresh.revision).toBeGreaterThan(old.revision);
  expect(await finish(config, fresh, 5)).toBe(true);
  expect(await finish(config, old, 1000)).toBe(false);
  expect(await finish(config, fresh, 1000)).toBe(false);
  expect((await state(config)).observed_max_second).toBe("5");
  await due(config);
  const pending = await claim(config);
  await transaction((db) =>
    configureEmailCapacityPolicy(db, { ...policy, maxPerDay: 10 }),
  );
  expect(await finish(config, pending)).toBe(false);
  expect((await state(config)).observation_usable).toBe(false);
});

it("anchors freshness at claim time and never clears a disabled policy or restore hold", async () => {
  const { config } = await setup(false),
    c = await claim(config);
  await pool.query(
    "update private.email_capacity_observers set started_at=clock_timestamp()-interval '15 seconds' where account_id=$1",
    [config.accountId],
  );
  await pool.query(
    "update private.email_capacity_limits set restore_not_before=clock_timestamp()+interval '24 hours' where account_id=$1",
    [config.accountId],
  );
  expect(await finish(config, c)).toBe(true);
  const s = await state(config);
  expect(s.enabled).toBe(false);
  expect(s.restore_not_before.getTime()).toBeGreaterThan(
    Date.now() + 23 * 3600000,
  );
  expect(s.valid_until.getTime()).toBeLessThan(Date.now() + 80000);
  await pool.query(
    "update private.email_capacity_limits set enabled=true where account_id=$1",
    [config.accountId],
  );
  expect((await admit(config)).reason).toBe("quota_unavailable");
});

it("serializes independent restricted processes and prevents runtime/browser policy writes", async () => {
  const { config } = await setup();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...parse(fs.readFileSync(".env.local")),
  };
  delete env.PITCHSIDE_DB_CONTEXT;
  const code = `import {pool,requireRuntimeDatabaseContext} from './apps/api/src/db.ts';requireRuntimeDatabaseContext();const r=await pool.query('select private.claim_email_capacity_observation($1,$2,$3) c',${JSON.stringify([config.accountId, config.region, config.observerRole])});console.log(JSON.stringify(r.rows[0].c));await pool.end();`;
  const outputs = await Promise.all(
    [1, 2].map(() =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", code],
        { env, timeout: 15000 },
      ),
    ),
  );
  const results = outputs.map((r) => JSON.parse(r.stdout.trim()));
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await finish(config, results.find(Boolean))).toBe(true);
  await expect(
    runtime.query("update private.email_capacity_limits set enabled=true"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query("select * from private.email_capacity_observers"),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"]) {
    const db = await pool.connect();
    await db.query("begin");
    try {
      await db.query(`set local role ${role}`);
      await expect(
        db.query("select private.claim_email_capacity_observation($1,$2,$3)", [
          config.accountId,
          config.region,
          config.observerRole,
        ]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.query("rollback");
      db.release();
    }
  }
});

it("rejects forged observation values and unregistered sources without creating quota policy", async () => {
  const { config } = await setup(),
    c = await claim(config);
  expect(
    (
      await one(
        runtime,
        "select private.finish_email_capacity_observation($1,$2,$3,$4,$5,'ok','NaN'::numeric,100,0) applied",
        [
          config.accountId,
          config.region,
          config.observerRole,
          c.claim_token,
          c.revision,
        ],
      )
    ).applied,
  ).toBe(false);
  const absent = { ...config, region: "eu-central-1" },
    p = provider(absent);
  expect(await p.client.refresh()).toBe("idle");
  expect(p.calls).toHaveLength(0);
  expect(await state(absent)).toBeUndefined();
});

it("supervises refresh and lets notification dispatch resume only after verified quota", async () => {
  const { config } = await setup(),
    p = provider(config),
    scope = JSON.stringify([
      config.region,
      config.accountId,
      "observer-dispatch",
      "pitchsidephysio.ie",
    ]);
  const d = await transaction(async (db) => {
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values('preferences.changed','profile',$1,$2,now()) returning id",
      [f.people.requester.id, [f.people.requester.id]],
    );
    f.events.push(e.id);
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Quota observer QA','Synthetic local fixture','/profile','SECURITY') returning id",
      [e.id, f.people.requester.id],
    );
    return one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,email_provider,email_provider_scope) values($1,$2,'email','ses',$3) returning id",
      [n.id, f.people.requester.id, scope],
    );
  });
  const send = vi.fn(async () => ({ messageId: "offline-observed-quota" })),
    t = { kind: "ses" as const, scope, send };
  await deliverClaimedEmail((await claimNextEmail(d.id, "ses"))!, t);
  expect(send).not.toHaveBeenCalled();
  const worker = createEmailCapacityRuntime(config, p.offline);
  try {
    const result = await worker.runOnce();
    expect(result.tasks[0].completed).toBe(1);
    await pool.query(
      "update private.deliveries set next_attempt_at=clock_timestamp()-interval '1 second' where id=$1",
      [d.id],
    );
    await deliverClaimedEmail((await claimNextEmail(d.id, "ses"))!, t);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    await worker.stop();
  }
});

it("runs scheduled refresh, reports a failed cycle, and preserves durable due time across restart", async () => {
  const { config } = await setup();
  const good = provider(config);
  const worker = createEmailCapacityRuntime(config, good.offline);
  worker.start({ immediate: true, keepAlive: false });
  try {
    await expect
      .poll(async () => (await state(config)).observation_usable, {
        timeout: 4000,
        interval: 25,
      })
      .toBe(true);
  } finally {
    await worker.stop();
  }
  expect(worker.snapshot().phase).toBe("stopped");
  expect(good.calls).toHaveLength(2);
  const bad = provider(config, { fail: true });
  const restarted = createEmailCapacityRuntime(config, bad.offline);
  try {
    await restarted.runOnce();
    expect(bad.calls).toHaveLength(0);
    await due(config);
    const result = await restarted.runOnce();
    expect(result.tasks[0].failed).toBe(1);
    expect((await observer(config)).error_code).toBe("unavailable");
    expect((await state(config)).observation_usable).toBe(false);
  } finally {
    await restarted.stop();
  }
});

it("rolls back a refresh whose claim expires while a database write is blocked", async () => {
  const { config } = await setup();
  const c = await claim(config);
  const blocker = await pool.connect();
  await pool.query(
    "update private.email_capacity_observers set lease_expires_at=clock_timestamp()+interval '1 second' where account_id=$1",
    [config.accountId],
  );
  await blocker.query("begin");
  await blocker.query(
    "lock table private.email_capacity_observers in share mode",
  );
  const pending = finish(config, c).then(
    (value) => ({ value, code: null }),
    (error) => ({ value: false, code: error.code }),
  );
  try {
    await expect
      .poll(
        async () =>
          Number(
            (
              await one(
                pool,
                "select count(*) n from pg_stat_activity where query like 'select private.finish_email_capacity_observation%' and wait_event_type='Lock'",
              )
            ).n,
          ),
        { timeout: 2000, interval: 25 },
      )
      .toBeGreaterThan(0);
    await expect
      .poll(
        async () =>
          (
            await one(
              pool,
              "select lease_expires_at<=clock_timestamp() expired from private.email_capacity_observers where account_id=$1",
              [config.accountId],
            )
          ).expired,
        { timeout: 3000, interval: 25 },
      )
      .toBe(true);
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
  const result = await pending;
  expect(result.value).toBe(false);
  expect([null, "40001"]).toContain(result.code);
  expect((await state(config)).observation_usable).toBe(false);
  expect((await observer(config)).last_success_at).toBeNull();
});
