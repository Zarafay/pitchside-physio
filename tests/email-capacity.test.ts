import { beforeAll, afterAll, it, expect } from "vitest";
import { randomInt, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { parse } from "dotenv";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { reserveNotificationEmailCapacity } from "../apps/api/src/email-capacity.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";

let f: RefundFixture;
const runtime = runtimePool(),
  accounts: string[] = [];
const region = "eu-west-1";
beforeAll(async () => {
  f = await createRefundFixture();
});
afterAll(async () => {
  await pool.query(
    "delete from private.email_capacity_admissions where account_id=any($1::text[])",
    [accounts],
  );
  await pool.query(
    "delete from private.email_capacity_limits where account_id=any($1::text[])",
    [accounts],
  );
  if (f) await cleanupRefundFixture(f);
  await runtime.end();
  await pool.end();
});
async function policy(changes: Record<string, number | boolean> = {}) {
  const account = String(randomInt(100000000000, 999999999999));
  accounts.push(account);
  const values = {
    max_per_second: 1000,
    max_per_day: 1000,
    auth_reserved_second: 1,
    essential_reserved_second: 1,
    auth_reserved_day: 2,
    essential_reserved_day: 3,
    observed_max_second: 1000,
    observed_max_day: 1000,
    observed_sent_day: 0,
    enabled: true,
    ...changes,
  };
  const names = Object.keys(values);
  await pool.query(
    `insert into private.email_capacity_limits(account_id,region,observed_at,valid_until,${names.join(",")}) values($1,$2,clock_timestamp()-interval '1 second',clock_timestamp()+interval '5 minutes',${names.map((_, i) => "$" + (i + 3)).join(",")})`,
    [account, region, ...Object.values(values)],
  );
  return account;
}
async function delivery(
  account: string,
  event = "job.match_found",
  configurationSet = "local-a",
) {
  return transaction(async (db) => {
    const e = await one(
      db,
      "insert into private.outbox(event_type,resource_type,resource_id,recipient_ids,processed_at) values($1,'profile',$2,$3,now()) returning id",
      [event, f.people.requester.id, [f.people.requester.id]],
    );
    const n = await one(
      db,
      "insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,'Capacity fixture','Synthetic quota fixture','/profile','SECURITY') returning id",
      [e.id, f.people.requester.id],
    );
    const d = await one(
      db,
      "insert into private.deliveries(notification_id,user_id,channel,status,attempts,claim_token,claimed_at,lease_expires_at,email_provider,email_provider_scope) values($1,$2,'email','sending',1,gen_random_uuid(),clock_timestamp(),clock_timestamp()+interval '60 seconds','ses',$3) returning id,claim_token",
      [
        n.id,
        f.people.requester.id,
        JSON.stringify([
          region,
          account,
          configurationSet,
          "pitchsidephysio.ie",
        ]),
      ],
    );
    return { deliveryId: d.id, claimToken: d.claim_token };
  });
}
const reserve = (d: Awaited<ReturnType<typeof delivery>>) =>
  reserveNotificationEmailCapacity(runtime, d);
const charged = (account: string) =>
  rows(
    pool,
    "select * from private.email_capacity_admissions where account_id=$1 order by admitted_at",
    [account],
  );
const authAdmission = async (account: string) =>
  (
    await one(
      pool,
      "select private.reserve_email_capacity_internal($1,$2,'auth',$3,$4,'auth') result",
      [account, region, randomUUID(), randomUUID()],
    )
  ).result;

it("shares one daily allowance across actual restricted processes and configuration sets", async () => {
  const a = await policy({ max_per_day: 10, observed_max_day: 10 });
  const first = [],
    second = [];
  for (let n = 0; n < 10; n++) {
    first.push(await delivery(a, "job.match_found", "set-one"));
    second.push(await delivery(a, "job.match_found", "set-two"));
  }
  const run = async (attempts: any[]) => {
    const env = { ...process.env, ...parse(fs.readFileSync(".env.local")) };
    delete env.PITCHSIDE_DB_CONTEXT;
    const r = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "tests/helpers/email-capacity-consumer.ts",
        JSON.stringify(attempts),
      ],
      { env, timeout: 10000 },
    );
    return JSON.parse(r.stdout);
  };
  const results = (await Promise.all([run(first), run(second)])).flat();
  expect(results.filter((r) => r.outcome === "allowed")).toHaveLength(5);
  expect(
    results.filter((r) => r.outcome === "deferred" && r.reason === "daily"),
  ).toHaveLength(15);
  expect(await charged(a)).toHaveLength(5);
  for (let n = 0; n < 3; n++)
    expect((await reserve(await delivery(a, "booking.paid"))).outcome).toBe(
      "allowed",
    );
  expect((await reserve(await delivery(a, "booking.paid"))).outcome).toBe(
    "deferred",
  );
  // Kernel-level Auth allocation only: actual authenticated Auth ingress is a
  // separate pending integration, not established by these two owner calls.
  expect((await authAdmission(a)).outcome).toBe("allowed");
  expect((await authAdmission(a)).outcome).toBe("allowed");
  expect((await authAdmission(a)).reason).toBe("daily");
  expect(await charged(a)).toHaveLength(10);
}, 20000);

it("derives class from the outbox rather than notification category", async () => {
  const a = await policy();
  const d = await delivery(a);
  expect((await reserve(d)).outcome).toBe("allowed");
  expect((await charged(a))[0].work_class).toBe("discovery");
});
it("authorizes an attempt once and preserves charges after source deletion", async () => {
  const a = await policy(),
    d = await delivery(a);
  const r = await Promise.all([reserve(d), reserve(d), reserve(d)]);
  expect(r.map((x) => x.outcome).sort()).toEqual([
    "allowed",
    "already_started",
    "already_started",
  ]);
  await pool.query("delete from private.deliveries where id=$1", [
    d.deliveryId,
  ]);
  expect(await charged(a)).toHaveLength(1);
});
it("rolls admission back with a failed send-boundary transaction", async () => {
  const a = await policy(),
    d = await delivery(a),
    db = await runtime.connect();
  try {
    await db.query("begin");
    expect((await reserveNotificationEmailCapacity(db, d)).outcome).toBe(
      "allowed",
    );
    await db.query("rollback");
  } finally {
    db.release();
  }
  expect(await charged(a)).toHaveLength(0);
  expect((await reserve(d)).outcome).toBe("allowed");
});
it("enforces rolling rate reservations and admits again after the actual window expires", async () => {
  const a = await policy({ max_per_second: 3, observed_max_second: 3 });
  expect((await reserve(await delivery(a))).outcome).toBe("allowed");
  const deferred = await reserve(await delivery(a));
  expect(deferred.outcome).toBe("deferred");
  if (deferred.outcome !== "deferred") throw Error("Expected rate limit");
  expect(deferred.reason).toBe("rate");
  expect((await reserve(await delivery(a, "booking.paid"))).outcome).toBe(
    "allowed",
  );
  expect((await authAdmission(a)).outcome).toBe("allowed");
  await new Promise((r) =>
    setTimeout(
      r,
      Math.max(0, new Date(deferred.retry_at).getTime() - Date.now()) + 1100,
    ),
  );
  expect((await reserve(await delivery(a))).outcome).toBe("allowed");
});
it("fails closed for missing, disabled, stale, future and restore-held quota observations", async () => {
  const missing = String(randomInt(100000000000, 999999999999));
  expect((await reserve(await delivery(missing))).outcome).toBe("deferred");
  const a = await policy({ enabled: false }),
    d = await delivery(a);
  expect((await reserve(d)).outcome).toBe("deferred");
  await pool.query(
    "update private.email_capacity_limits set enabled=true,observed_at=clock_timestamp()-interval '10 minutes',valid_until=clock_timestamp()-interval '1 minute' where account_id=$1",
    [a],
  );
  expect((await reserve(d)).outcome).toBe("deferred");
  await pool.query(
    "update private.email_capacity_limits set observed_at=clock_timestamp()+interval '1 minute',valid_until=clock_timestamp()+interval '2 minutes' where account_id=$1",
    [a],
  );
  expect((await reserve(d)).outcome).toBe("deferred");
  await pool.query(
    "update private.email_capacity_limits set observed_at=clock_timestamp(),valid_until=clock_timestamp()+interval '2 minutes',restore_not_before=clock_timestamp()+interval '1 day' where account_id=$1",
    [a],
  );
  expect((await reserve(d)).outcome).toBe("deferred");
  expect(await charged(a)).toHaveLength(0);
});
it("honors observed quota reductions and conservatively adds provider daily usage", async () => {
  const a = await policy({ observed_max_day: 6, observed_sent_day: 1 });
  expect((await reserve(await delivery(a))).outcome).toBe("deferred");
  expect((await reserve(await delivery(a, "booking.paid"))).outcome).toBe(
    "allowed",
  );
  await pool.query(
    "update private.email_capacity_limits set observed_max_day=1 where account_id=$1",
    [a],
  );
  expect((await authAdmission(a)).outcome).toBe("deferred");
});
it("excludes charges older than 24 hours without deleting their receipts", async () => {
  const a = await policy({ max_per_day: 6, observed_max_day: 6 });
  expect((await reserve(await delivery(a))).outcome).toBe("allowed");
  expect((await reserve(await delivery(a))).outcome).toBe("deferred");
  await pool.query(
    "update private.email_capacity_admissions set admitted_at=clock_timestamp()-interval '24 hours 1 second' where account_id=$1",
    [a],
  );
  expect((await reserve(await delivery(a))).outcome).toBe("allowed");
  expect(await charged(a)).toHaveLength(2);
});
it("rejects wrong claims, expired claims, sent boundaries, non-SES and malformed scopes", async () => {
  const a = await policy(),
    d = await delivery(a);
  expect((await reserve({ ...d, claimToken: randomUUID() })).outcome).toBe(
    "invalid",
  );
  await pool.query(
    "update private.deliveries set lease_expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [d.deliveryId],
  );
  expect((await reserve(d)).outcome).toBe("invalid");
  await pool.query(
    "update private.deliveries set lease_expires_at=clock_timestamp()+interval '60 seconds',smtp_started_at=clock_timestamp() where id=$1",
    [d.deliveryId],
  );
  expect((await reserve(d)).outcome).toBe("invalid");
  await pool.query(
    "update private.deliveries set smtp_started_at=null,email_provider='mailpit' where id=$1",
    [d.deliveryId],
  );
  expect((await reserve(d)).outcome).toBe("invalid");
  for (const scope of [
    "broken",
    "{}",
    "null",
    JSON.stringify([region, a, null, "pitchsidephysio.ie"]),
    JSON.stringify([region, a, "local", "wrong.example"]),
  ]) {
    await pool.query(
      "update private.deliveries set email_provider='ses',email_provider_scope=$2 where id=$1",
      [d.deliveryId, scope],
    );
    expect((await reserve(d)).outcome).toBe("invalid");
  }
  expect(await charged(a)).toHaveLength(0);
});
it("keeps browser/runtime roles from changing policy, charges or caller-selected classes", async () => {
  for (const role of ["anon", "authenticated", "pitchside_api"]) {
    const p = await one(
      pool,
      "select has_table_privilege($1,'private.email_capacity_limits','INSERT') limits,has_table_privilege($1,'private.email_capacity_admissions','INSERT') admissions,has_function_privilege($1,'private.reserve_email_capacity_internal(text,text,text,uuid,uuid,text)','EXECUTE') kernel,has_function_privilege($1,'private.reserve_notification_email_capacity(uuid,uuid)','EXECUTE') wrapper",
      [role],
    );
    expect(p).toEqual({
      limits: false,
      admissions: false,
      kernel: false,
      wrapper: role === "pitchside_api",
    });
  }
  await expect(
    runtime.query(
      "select private.reserve_email_capacity_internal('123456789012','eu-west-1','auth',$1,$2,'auth')",
      [randomUUID(), randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});
it("rechecks the claim after waiting for the capacity policy lock", async () => {
  const a = await policy(),
    d = await delivery(a),
    db = await pool.connect();
  let waiting: ReturnType<typeof reserve> | undefined;
  try {
    await pool.query(
      "update private.deliveries set lease_expires_at=clock_timestamp()+interval '1 second' where id=$1",
      [d.deliveryId],
    );
    await db.query("begin");
    await db.query(
      "select * from private.email_capacity_limits where account_id=$1 for update",
      [a],
    );
    waiting = reserve(d);
    const settled = waiting.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await db.query("select pg_sleep(1.2)");
    await db.query("commit");
    const result = await settled;
    expect("error" in result && (result.error as any).code).toBe("40001");
    expect(await charged(a)).toHaveLength(0);
  } finally {
    await db.query("rollback");
    db.release();
    if (waiting) await waiting.catch(() => {});
  }
});

it("rolls back when ledger contention outlives the quota observation", async () => {
  const a = await policy(),
    d = await delivery(a),
    db = await pool.connect();
  let waiting: ReturnType<typeof reserve> | undefined;
  try {
    await pool.query(
      "update private.email_capacity_limits set observed_at=clock_timestamp(),valid_until=clock_timestamp()+interval '1 second' where account_id=$1",
      [a],
    );
    await db.query("begin");
    await db.query(
      "lock table private.email_capacity_admissions in access exclusive mode",
    );
    waiting = reserve(d);
    const settled = waiting.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await db.query("select pg_sleep(1.2)");
    await db.query("commit");
    const result = await settled;
    // Relation-lock acquisition can precede the initial freshness check or
    // occur during execution. Neither path may authorize a stale send.
    if ("error" in result) expect((result.error as any).code).toBe("40001");
    else
      expect(result.value).toMatchObject({
        outcome: "deferred",
        reason: "quota_unavailable",
      });
    expect(await charged(a)).toHaveLength(0);
  } finally {
    await db.query("rollback");
    db.release();
    if (waiting) await waiting.catch(() => {});
  }
});

for (const phase of ["uncommitted", "committed"] as const)
  it(`preserves the admission boundary after killing a ${phase} restricted consumer`, async () => {
    const a = await policy(),
      d = await delivery(a);
    const env = { ...process.env, ...parse(fs.readFileSync(".env.local")) };
    delete env.PITCHSIDE_DB_CONTEXT;
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "tests/helpers/email-capacity-consumer.ts",
        JSON.stringify([d]),
        phase,
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const stopped = new Promise<string | null>((resolve) =>
      child.once("exit", (_code, signal) => resolve(signal)),
    );
    try {
      const result = await new Promise<any>((resolve, reject) => {
        let output = "";
        const timer = setTimeout(
          () =>
            reject(
              Error("Restricted consumer did not reach admission boundary"),
            ),
          5000,
        );
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.stdout.on("data", (chunk) => {
          output += chunk.toString();
          try {
            const parsed = JSON.parse(output);
            clearTimeout(timer);
            resolve(parsed);
          } catch {}
        });
        child.once("exit", () => {
          clearTimeout(timer);
        reject(Error("Consumer exited before a complete receipt"));
        });
      });
      expect(result[0].outcome).toBe("allowed");
      child.kill("SIGKILL");
      expect(await stopped).toBe("SIGKILL");
      expect((await reserve(d)).outcome).toBe(
        phase === "committed" ? "already_started" : "allowed",
      );
      expect(await charged(a)).toHaveLength(1);
    } finally {
      child.kill("SIGKILL");
      await stopped;
    }
  }, 10000);
