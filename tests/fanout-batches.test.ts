import { beforeAll, afterAll, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { matching } from "../apps/api/src/domain.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { outboxQueueSource } from "../apps/api/src/outbox-queue-source.ts";
import { emailQueueSource } from "../apps/api/src/email-queue-source.ts";
import {
  claimOutboxPublication,
  startOutboxPublication,
  finishOutboxPublication,
  consumeOutboxPublication,
  publicationBody,
} from "../apps/api/src/outbox-queue.ts";
import { pipelineConfiguration } from "./helpers/notification-runtime-provider.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { provisionalPolicy as policy } from "../packages/contracts/src/policies.ts";

const tag = randomUUID(),
  prefix = randomUUID().slice(0, 24);
const people = Array.from(
  { length: 5000 },
  (_, i) => prefix + (i + 1).toString(16).padStart(12, "0"),
);
const config = pipelineConfiguration(tag),
  source = outboxQueueSource(config.outbox),
  email = emailQueueSource(config.email);
const transportTrigger = "qa_fanout_transport_" + tag.replaceAll("-", "");
const fault = "qa_fanout_binding_" + tag.replaceAll("-", "");
const childConfig = ".local/fanout-crash-" + tag + ".json";
let f: RefundFixture;
let child: ChildProcess | undefined;
const metrics: Record<string, unknown> = {};
const sqlLiteral = (s: string) => "'" + s.replaceAll("'", "''") + "'";
const state = (id: string) =>
  one(pool, "select * from private.outbox where id=$1", [id]);
const notes = (id: string) =>
  rows<{ user_id: string }>(
    pool,
    "select user_id from public.notifications where event_id=$1 order by user_id",
    [id],
  );
async function api(path: string, body: unknown, who = "requester") {
  const response = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + f.people[who].token,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}
async function publish(id: string) {
  const claim = await claimOutboxPublication(source, id);
  expect(claim).not.toBeNull();
  expect(await startOutboxPublication(source, claim!)).toBe(true);
  expect(
    await finishOutboxPublication(source, claim!, "offline-" + randomUUID()),
  ).toBe(true);
  return publicationBody(claim!);
}
async function batch(id: string) {
  const before = (await state(id))!;
  expect(await consumeOutboxPublication(source, await publish(id), email)).toBe(
    "applied",
  );
  const after = (await state(id))!;
  expect(after.attempts).toBe(before.attempts + 1);
  return after;
}
async function finish(id: string) {
  for (let i = 0; i < 60; i++) {
    if ((await state(id))!.processed_at) return;
    await batch(id);
  }
  throw Error("Fanout did not finish within its expected batch count");
}
async function fixture(count: number) {
  const job = await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at)
    values($1,$1,$2,'Other',$3,'Synthetic load venue',now()+interval '700 days',now()+interval '700 days',now()+interval '700 days 2 hours') returning *`,
    [f.people.requester.id, "Fanout QA " + tag, "Load " + tag],
  );
  f.jobs.push(job.id);
  return one(
    pool,
    `insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata,queue_scope)
    values('job.match_found','job',$1,$2,$3,'{"fixture_version":1}',$4) returning *`,
    [job.id, f.people.requester.id, people.slice(0, count), source.scope],
  );
}
beforeAll(() => waitForSharedIPBudget({ api: 30, auth: 8, mfa: 4 }), 65000);
beforeAll(async () => {
  f = await createRefundFixture();
  await transaction(async (db) => {
    await db.query(
      "insert into auth.users(id,email) select id,'fanout-'||$2||'-'||id::text||'@example.test' from unnest($1::uuid[]) id",
      [people, tag],
    );
    await db.query(
      `insert into public.profiles(id,email,full_name,profession,is_practitioner,verification_status,sports,preferred_counties)
      select id,email,'Synthetic fanout practitioner','Physiotherapist',true,'verified',array['Other'],array[$2] from auth.users where id=any($1::uuid[])`,
      [people, "Load " + tag],
    );
    await db.query(
      `insert into public.credentials(user_id,kind,label,status)
      select p.id,k.kind,'Synthetic load evidence','approved' from unnest($1::uuid[]) p(id) cross join unnest($2::text[]) k(kind)`,
      [people, policy.requiredCredentialKinds],
    );
    // Only this disposable publisher's jobs are atomically bound to the offline
    // queue, preventing the unrelated local Mailpit worker racing the test.
    await db.query(`create function private.${transportTrigger}() returns trigger language plpgsql as $$begin
      if new.actor_id=${sqlLiteral(f.people.requester.id)}::uuid and new.event_type in('job.published','job.match_found') then new.queue_scope=${sqlLiteral(source.scope)};end if;return new;end$$;
      create trigger ${transportTrigger} before insert on private.outbox for each row execute function private.${transportTrigger}()`);
  });
}, 60000);
afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, "exit");
    child.kill("SIGKILL");
    await stopped;
  }
  fs.rmSync(childConfig, { force: true });
  await pool.query(
    `alter table private.deliveries drop constraint if exists ${fault}`,
  );
  await pool.query(
    `drop trigger if exists ${transportTrigger} on private.outbox;drop function if exists private.${transportTrigger}()`,
  );
  if (f) {
    f.jobs = [
      ...new Set([
        ...f.jobs,
        ...(
          await rows(pool, "select id from public.jobs where owner_id=$1", [
            f.people.requester.id,
          ])
        ).map((r) => r.id),
      ]),
    ];
    await cleanupRefundFixture(f);
  }
  // These Auth rows were bulk-created without passwords, identities or sessions.
  // Delete only the recorded synthetic IDs, after removing their exact state.
  await transaction(async (db) => {
    await db.query(
      "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($1::uuid[]) or recipient_ids && $1::uuid[] order by id for update",
      [people],
    );
    await db.query(
      "select id from public.profiles where id=any($1::uuid[]) order by id for update",
      [people],
    );
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($1::uuid[])",
        [people],
      )
    ).map((r) => r.id);
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[]))",
      [es, people],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[])",
      [es, people],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($1::uuid[])",
      [people],
    );
    await db.query(
      "delete from public.availability_blocks where user_id=any($1::uuid[])",
      [people],
    );
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [people],
    );
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      people,
    ]);
    await db.query(
      "delete from auth.users where id=any($1::uuid[]) and email like $2",
      [people, "fanout-" + tag + "-%@example.test"],
    );
  });
  fs.writeFileSync(
    ".local/fanout-batch-metrics.json",
    JSON.stringify(
      { checked_at: new Date().toISOString(), ...metrics },
      null,
      2,
    ) + "\n",
  );
  await pool.end();
}, 60000);

it("keeps completed batches through atomic binding failures, holds only after six failures and safely replays the remaining audience", async () => {
  const e = await fixture(750);
  for (let i = 0; i < 6; i++) await batch(e.id);
  expect(await notes(e.id)).toHaveLength(600);
  await pool.query(
    `alter table private.deliveries add constraint ${fault} check(email_queue_scope is distinct from ${sqlLiteral(email.scope)} or user_id<>${sqlLiteral(people[650])}::uuid) not valid`,
  );
  try {
    for (let i = 1; i <= 6; i++) {
      const s = await batch(e.id);
      expect(s).toMatchObject({
        fanout_batches: 6,
        fanout_after: people[599],
        fanout_failures: i,
        processed_at: null,
        error: "FANOUT_FAILED",
      });
      expect(await notes(e.id)).toHaveLength(600);
      expect(Boolean(s.dead_lettered_at)).toBe(i === 6);
      if (i < 6)
        await pool.query(
          "update private.outbox set next_attempt_at=clock_timestamp() where id=$1",
          [e.id],
        );
    }
    expect(await claimOutboxPublication(source, e.id)).toBeNull();
  } finally {
    await pool.query(`alter table private.deliveries drop constraint ${fault}`);
  }
  const response = await api(
    "/admin/outbox/" + e.id + "/retry",
    { reason: "Synthetic binding failure repaired and reviewed." },
    "admin",
  );
  expect(response.status).toBe(200);
  expect(await state(e.id)).toMatchObject({
    fanout_after: people[599],
    fanout_batches: 6,
    fanout_failures: 0,
    replay_count: 1,
  });
  await finish(e.id);
  expect((await notes(e.id)).map((r) => r.user_id)).toEqual(
    people.slice(0, 750),
  );
  expect((await state(e.id))!.fanout_batches).toBe(8);
}, 60000);

it("publishes to 5000 actual matches, survives a killed restricted worker after batch two and resumes without skips or duplicate recipients", async () => {
  const start = performance.now();
  const startsAt = Date.now() + 701 * 86400000;
  const response = await api("/jobs", {
    title: "Fanout load fixture " + tag,
    sport: "Other",
    county: "Load " + tag,
    venue: "Synthetic load venue",
    starts_at: new Date(startsAt).toISOString(),
    arrival_at: new Date(startsAt).toISOString(),
    ends_at: new Date(startsAt + 7200000).toISOString(),
    profession: "Physiotherapist",
    description: "Synthetic 5000-recipient fanout acceptance fixture.",
  });
  metrics.publication_http_ms = Math.round(performance.now() - start);
  expect(response.status).toBe(201);
  f.jobs.push(response.data.id);
  const e = await one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='job.match_found'",
    [response.data.id],
  );
  expect(e.recipient_ids).toEqual(people);
  fs.writeFileSync(
    childConfig,
    JSON.stringify({
      eventId: e.id,
      outbox: config.outbox,
      email: config.email,
    }),
    { mode: 0o600 },
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PITCHSIDE_DB_CONTEXT: "runtime",
  };
  // The administrative test runner loaded its URL into process.env. Let the
  // child's database module load the restricted URL from .env.local instead.
  delete env.DATABASE_URL;
  child = spawn(
    process.execPath,
    ["--import", "tsx", "tests/helpers/fanout-crash-child.ts", childConfig],
    { cwd: process.cwd(), env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  let stderr = "";
  child.stderr?.on("data", (x) => {
    stderr += x.toString();
  });
  const signal = await new Promise<any>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          Error("Crash worker did not reach two committed batches: " + stderr),
        ),
      20000,
    );
    child!.once("message", (m) => {
      clearTimeout(timer);
      resolve(m);
    });
    child!.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child!.once("exit", () => {
      clearTimeout(timer);
      reject(Error("Crash worker exited before checkpoint: " + stderr));
    });
  });
  expect(signal).toMatchObject({
    committed_batches: 2,
    runtime_user: "pitchside_api",
  });
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  expect((await exited)[1]).toBe("SIGKILL");
  expect(await state(e.id)).toMatchObject({
    fanout_batches: 2,
    fanout_after: people[199],
    processed_at: null,
  });
  expect(await notes(e.id)).toHaveLength(200);
  // Mirrors the array mutation performed by closure. A positional offset would
  // now skip the next still-eligible person. Live eligibility changes are later
  // in the audience so every one must be rechecked after restart.
  await pool.query(
    "update private.outbox set recipient_ids=array_remove(recipient_ids,$2) where id=$1",
    [e.id, people[0]],
  );
  await pool.query(
    "update public.profiles set account_state='closing' where id=$1",
    [people[210]],
  );
  await pool.query(
    "update public.profiles set notifications=notifications||'{\"discovery\":false}'::jsonb where id=$1",
    [people[211]],
  );
  await pool.query(
    "update public.profiles set profession='Student physiotherapist' where id=$1",
    [people[212]],
  );
  await pool.query(
    "insert into public.availability_blocks(user_id,starts_at,ends_at) values($1,$2,$3)",
    [people[213], response.data.arrival_at, response.data.ends_at],
  );
  await pool.query(
    "update public.credentials set status='rejected' where user_id=$1 and kind='insurance'",
    [people[214]],
  );
  await pool.query(
    "update public.profiles set verification_status='suspended' where id=$1",
    [people[215]],
  );
  const job = await one(pool, "select * from public.jobs where id=$1", [
    response.data.id,
  ]);
  for (const uid of people.slice(210, 216))
    expect(await matching(pool, job, uid)).toEqual([]);
  expect(await matching(pool, job, people[200])).toEqual([people[200]]);
  const body = await publish(e.id);
  const concurrent = await Promise.all([
    consumeOutboxPublication(source, body, email),
    consumeOutboxPublication(source, body, email),
  ]);
  expect(concurrent.filter((x) => x === "applied")).toHaveLength(1);
  expect(
    concurrent.every((x) => ["applied", "busy", "duplicate"].includes(x)),
  ).toBe(true);
  expect(await consumeOutboxPublication(source, signal.last_body, email)).toBe(
    "duplicate",
  );
  const resumed = performance.now();
  await finish(e.id);
  metrics.resume_ms = Math.round(performance.now() - resumed);
  const expected = people.filter((_, i) => i < 210 || i > 215);
  expect((await notes(e.id)).map((r) => r.user_id)).toEqual(expected);
  expect(await state(e.id)).toMatchObject({
    fanout_batches: 50,
    fanout_failures: 0,
    attempts: 50,
  });
  expect((await state(e.id))!.processed_at).toBeTruthy();
  const deliveries = await one(
    pool,
    `select count(*)::int total,count(*) filter(where d.email_queue_scope=$2 and d.email_provider='ses' and d.email_provider_scope=$3 and d.status='queued')::int bound
    from private.deliveries d join public.notifications n on n.id=d.notification_id where n.event_id=$1 and d.channel='email'`,
    [e.id, email.scope, email.providerScope],
  );
  expect(deliveries).toEqual({ total: 4994, bound: 4994 });
  expect(await claimOutboxPublication(source, e.id)).toBeNull();
  for (const uid of people.slice(210, 216))
    expect(
      await canReceive(pool, {
        ...(await one(pool, "select * from public.profiles where id=$1", [
          uid,
        ])),
        event_id: e.id,
        user_id: uid,
        category: "DISCOVERY",
        is_admin: false,
      }),
    ).toBe(false);
  metrics.acceptance = {
    published_audience: 5000,
    committed_before_kill: 200,
    final_notifications: expected.length,
    batches: 50,
    killed_signal: "SIGKILL",
    transport: "offline queue acceptance; no external email",
  };
}, 120000);
