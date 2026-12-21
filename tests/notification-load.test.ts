import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import Stripe from "stripe";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { createAuthClient } from "../apps/api/src/auth.ts";
import { structuredMessages } from "../apps/api/src/domain.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { bulkDiscoveryFixture } from "./helpers/bulk-discovery-fixture.ts";
import { pipelineConfiguration } from "./helpers/notification-runtime-provider.ts";
import { outboxQueueSource } from "../apps/api/src/outbox-queue-source.ts";
import { emailQueueSource } from "../apps/api/src/email-queue-source.ts";
import { feedbackSource } from "../apps/api/src/ses-feedback-source.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const percentile = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * p) - 1)] ?? 0;
const summary = (xs: number[]) => ({
  count: xs.length,
  p50_ms: Math.round(percentile(xs, 0.5)),
  p95_ms: Math.round(percentile(xs, 0.95)),
  p99_ms: Math.round(percentile(xs, 0.99)),
  max_ms: Math.round(Math.max(0, ...xs)),
});
const literal = (x: string) => "'" + x.replaceAll("'", "''") + "'";
it("measures 5000-recipient fanout with 100 simultaneous messages, duplicate signed payment callbacks, Auth mail and security notification delivery", async () => {
  await waitForSharedIPBudget({ api: 220, auth: 12, mfa: 8 });
  const tag = randomUUID(),
    bulk = bulkDiscoveryFixture(),
    trigger = "qa_load_" + tag.replaceAll("-", ""),
    path = ".local/notification-load-" + tag + ".json";
  function config(workClass: "essential" | "discovery") {
    const c = pipelineConfiguration(tag + "-" + workClass);
    c.outbox = {
      ...c.outbox,
      workClass,
      publisherRole: workClass + "-outbox-pub",
      consumerRole: workClass + "-outbox-sub",
    };
    c.email = {
      ...c.email,
      workClass,
      publisherRole: workClass + "-email-pub",
      consumerRole: workClass + "-email-sub",
    };
    return c;
  }
  const configs = {
    essential: config("essential"),
    discovery: config("discovery"),
  };
  const sources = Object.fromEntries(
    Object.entries(configs).map(([k, v]) => [
      k,
      {
        outbox: outboxQueueSource(v.outbox),
        email: emailQueueSource(v.email),
        feedback: feedbackSource(v.feedback),
      },
    ]),
  );
  const allScopes = Object.values(sources).flatMap((s) => [
    s.outbox.scope,
    s.email.scope,
    s.feedback.scope,
  ]);
  let f: RefundFixture | undefined,
    g: RefundFixture | undefined,
    child: ChildProcess | undefined,
    unrelated: any,
    latest: any,
    childError = "",
    exit: Promise<any> | undefined;
  const captures: string[] = [],
    metrics: Record<string, number[]> = {
      baseline_read: [],
      loaded_read: [],
      messages: [],
      callbacks: [],
      security: [],
      auth: [],
    };
  const capacityPolicy = offlineEmailCapacityPolicy();
  let phase = "setup";
  let startedAt = "";
  const report: any = {
    local_only: true,
    provider_transport:
      "intercepted AWS SDK; equal 100ms SES delay in both classes; default worker cadence; no external email/payment",
    native_or_production_acceptance: false,
  };
  async function request(
    route: string,
    actor: any,
    body?: unknown,
    metric?: string,
  ) {
    const start = performance.now();
    const r = await fetch("http://127.0.0.1:4100/api" + route, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        ...(actor ? { Authorization: "Bearer " + actor.token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (metric) metrics[metric].push(performance.now() - start);
    return { status: r.status, data: await r.json() };
  }
  async function until(check: () => Promise<boolean>, timeout = 60000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await check()) return;
      if (child?.exitCode !== null && child?.exitCode !== undefined)
        throw Error("Load worker exited: " + childError);
      await pause(100);
    }
    throw Error(`Load acceptance timed out: ${phase}`);
  }
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.send({ kind: "stop" });
      await Promise.race([exit, pause(10000)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exit;
      }
    }
  }
  try {
    // Intercepted SES still uses the real shared quota admission gate. Own
    // disposable observations, as the other offline provider suites do.
    await capacityPolicy.setup();
    f = await createRefundFixture();
    g = await createRefundFixture();
    await bulk.create();
    const actors = [
        f.people.requester,
        f.people.practitioner,
        g.people.requester,
        g.people.practitioner,
      ],
      owned = [
        ...actors.map((a) => a.id),
        f.people.admin.id,
        g.people.admin.id,
      ];
    await pool.query(`create function private.${trigger}() returns trigger language plpgsql as $$begin
   if new.actor_id=any(array[${owned.map(literal).join(",")}]::uuid[]) or new.resource_id=any(array[${owned.map(literal).join(",")}]::uuid[]) then
   new.queue_scope=case when private.notification_work_class(new.event_type)='discovery' then ${literal(sources.discovery.outbox.scope)} else ${literal(sources.essential.outbox.scope)} end;end if;return new;end$$;
   create trigger ${trigger} before insert on private.outbox for each row execute function private.${trigger}()`);
    const threads: string[] = [];
    for (const actor of actors) {
      const j = await one(
        pool,
        "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at) values($1,$1,'Synthetic message load','Rugby','Dublin','Synthetic venue',now()+interval '710 days',now()+interval '710 days',now()+interval '710 days 2 hours') returning id",
        [g.people.admin.id],
      );
      f.jobs.push(j.id);
      const c = await one(
        pool,
        "insert into public.conversations(job_id,kind) values($1,'fixture') returning id",
        [j.id],
      );
      threads.push(c.id);
      await pool.query(
        "insert into public.conversation_members(conversation_id,user_id,access_kind) values($1,$2,'participant'),($1,$3,'candidate')",
        [c.id, g.people.admin.id, actor.id],
      );
    }
    const payment = await paidRefundBooking(f);
    // Seed a valid awaiting-payment provider fixture; settlement itself must come
    // through the signed HTTP callback and maintained provider-event processor.
    await transaction(async (db) => {
      await db.query("delete from public.payments where booking_id=$1", [
        payment.b.id,
      ]);
      await db.query(
        "update public.bookings set status='awaiting_payment',payment_status='pending',identity_revealed_at=null,reserved_until=clock_timestamp()+interval '15 minutes' where id=$1",
        [payment.b.id],
      );
      await db.query("update public.jobs set status='reserved' where id=$1", [
        payment.j.id,
      ]);
      await db.query(
        "update private.payment_attempts set status='requires_payment_method' where id=$1",
        [payment.a.id],
      );
      await db.query(
        "update public.profiles set profession='Physiotherapist' where id=$1",
        [f!.people.practitioner.id],
      );
      await db.query(
        "insert into public.credentials(user_id,kind,label,status) select $1,k,'Synthetic payment evidence','approved' from unnest(array['qualification','insurance']) k",
        [f!.people.practitioner.id],
      );
    });
    const extraLogin = await createAuthClient().auth.signInWithPassword({
      email: f.people.requester.email,
      password: localDemoPassword(),
    });
    expect(extraLogin.error).toBeNull();
    const sessionId = JSON.parse(
      Buffer.from(
        extraLogin.data.session!.access_token.split(".")[1],
        "base64url",
      ).toString(),
    ).session_id;
    unrelated = await pool.connect();
    await unrelated.query("begin");
    await unrelated.query(
      "select id from private.outbox where queue_scope is null or not(queue_scope=any($1::text[])) order by id for update",
      [Object.values(sources).map((s) => s.outbox.scope)],
    );
    await unrelated.query(
      "select id from private.deliveries where channel='email' and (email_queue_scope is null or not(email_queue_scope=any($1::text[]))) order by id for update",
      [Object.values(sources).map((s) => s.email.scope)],
    );
    fs.writeFileSync(path, JSON.stringify(configs), { mode: 0o600 });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PITCHSIDE_DB_CONTEXT: "runtime",
    };
    delete env.DATABASE_URL;
    child = spawn(
      process.execPath,
      ["--import", "tsx", "tests/helpers/notification-load-worker.ts", path],
      { env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
    );
    exit = once(child, "exit");
    child.stderr!.on("data", (x) => (childError += x.toString()));
    let ready = false;
    child.on("message", (m: any) => {
      if (m.kind === "ready") {
        expect(m.runtime_user).toBe("pitchside_api");
        ready = true;
      } else latest = m;
    });
    phase = "worker readiness";
    await until(async () => ready, 10000);
    child.send({ kind: "start" });
    phase = "initial essential fanout";
    await until(
      async () =>
        Number(
          (
            await one(
              pool,
              "select count(*) n from private.outbox where queue_scope=$1 and processed_at is null",
              [sources.essential.outbox.scope],
            )
          ).n,
        ) === 0,
    );
    await Promise.all(
      Array.from({ length: 30 }, async () =>
        expect(
          (await request("/v1/me", actors[0], undefined, "baseline_read"))
            .status,
        ).toBe(200),
      ),
    );
    startedAt = (
      await one(pool, "select clock_timestamp() at")
    ).at.toISOString();
    const t = Date.now() + 720 * 86400000;
    const posted = await request("/v1/jobs", f.people.requester, {
      title: "Synthetic 5000 recipient load",
      sport: "Other",
      county: bulk.county,
      venue: "Synthetic load venue",
      starts_at: new Date(t).toISOString(),
      arrival_at: new Date(t).toISOString(),
      ends_at: new Date(t + 7200000).toISOString(),
      profession: "Physiotherapist",
      description: "Synthetic notification priority load acceptance.",
    });
    expect(posted.status).toBe(201);
    f.jobs.push(posted.data.id);
    const event = await one(
      pool,
      "select id,recipient_ids from private.outbox where resource_id=$1 and event_type='job.match_found'",
      [posted.data.id],
    );
    expect(event.recipient_ids).toEqual(bulk.people);
    phase = "first discovery batch";
    await until(
      async () =>
        Number(
          (
            await one(
              pool,
              "select fanout_batches from private.outbox where id=$1",
              [event.id],
            )
          ).fanout_batches,
        ) >= 1,
    );
    const callbackId = "evt_load_" + tag.replaceAll("-", "");
    f.events.push(callbackId);
    const envelope = {
      id: callbackId,
      object: "event",
      type: "payment_intent.succeeded",
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: {
        object: {
          id: payment.a.provider_object_id,
          object: "payment_intent",
          amount: payment.a.amount,
          amount_received: payment.a.amount,
          currency: "eur",
          status: "succeeded",
        },
      },
    };
    const payload = JSON.stringify(envelope),
      stripe = new Stripe("sk_test_offline_signature_fixture_only"),
      signature = stripe.webhooks.generateTestHeaderString({
        payload,
        secret: process.env.STRIPE_WEBHOOK_SECRET!,
      });
    const load = await Promise.all([
      ...Array.from({ length: 100 }, async (_, i) => {
        const a = i % 4;
        const r = await request(
          "/v1/conversations/" + threads[a] + "/messages",
          actors[a],
          { body: structuredMessages[0], client_message_id: randomUUID() },
          "messages",
        );
        expect(r.status).toBe(201);
        expect(r.data.status).toBe("released");
        return r.data.id;
      }),
      ...Array.from({ length: 20 }, async () => {
        const start = performance.now();
        const r = await fetch("http://127.0.0.1:4100/api/webhooks/stripe", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": signature,
          },
          body: payload,
        });
        metrics.callbacks.push(performance.now() - start);
        expect(r.status).toBe(200);
        await r.json();
      }),
      ...Array.from({ length: 30 }, async () =>
        expect(
          (await request("/v1/me", actors[1], undefined, "loaded_read")).status,
        ).toBe(200),
      ),
      request(
        "/v1/me/sessions/" + sessionId + "/revoke",
        f.people.requester,
        { password: localDemoPassword() },
        "security",
      ).then((r) => expect(r.status).toBe(200)),
      request(
        "/auth/password-reset",
        undefined,
        { email: g.people.requester.email },
        "auth",
      ).then((r) => expect(r.status).toBe(200)),
    ]);
    expect(new Set(load.slice(0, 100)).size).toBe(100);
    phase = "complete fanout and essential delivery";
    await until(async () => {
      const s = await one(
        pool,
        "select (select processed_at is not null from private.outbox where id=$1) fanout,(select status='confirmed' and payment_status='paid' from public.bookings where id=$2) paid,(select count(*)::int from public.notifications n join private.outbox e on e.id=n.event_id where e.resource_id=any($3::uuid[]) and e.event_type='message.fixture_released') messages,(select count(*)::int from private.deliveries d join public.notifications n on n.id=d.notification_id join private.outbox e on e.id=n.event_id where e.queue_scope=$4 and d.channel='email' and d.status<>'accepted') pending",
        [event.id, payment.b.id, threads, sources.essential.outbox.scope],
      );
      return s.fanout && s.paid && s.messages === 100 && s.pending === 0;
    }, 90000);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.notifications where event_id=$1",
          [event.id],
        )
      ).n,
    ).toBe(5000);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from public.payments where booking_id=$1",
          [payment.b.id],
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='payment.succeeded'",
          [payment.b.id],
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.provider_events where id=$1",
          [callbackId],
        )
      ).n,
    ).toBe(1);
    expect(
      (
        await one(
          pool,
          "select count(*)::int n from private.outbox where resource_id=$1 and event_type='auth.session_revoked' and created_at>=$2",
          [f.people.requester.id, startedAt],
        )
      ).n,
    ).toBe(1);
    phase = "local Auth capture";
    await until(async () => {
      const r = await fetch("http://127.0.0.1:55424/api/v1/messages");
      const d = await r.json();
      const found = d.messages.filter((m: any) =>
        m.To?.some((x: any) => x.Address === g!.people.requester.email),
      );
      for (const m of found) if (!captures.includes(m.ID)) captures.push(m.ID);
      return captures.length > 0;
    }, 5000);
    await stop();
    expect((await exit!)[0]).toBe(0);
    expect(latest.kind).toBe("final");
    expect(
      latest.workers.every((w: any) =>
        w.tasks.every((t: any) => t.failed === 0),
      ),
    ).toBe(true);
    const intents = await rows(
      pool,
      `select e.event_type,e.created_at committed_reference,n.created_at planned_at,d.id delivery_id,d.status from private.outbox e join public.notifications n on n.event_id=e.id join private.deliveries d on d.notification_id=n.id and d.channel='email' where e.queue_scope=$1 and e.created_at>=$2`,
      [sources.essential.outbox.scope, startedAt],
    );
    const planning = intents.map(
      (r) =>
        new Date(r.planned_at).getTime() -
        new Date(r.committed_reference).getTime(),
    );
    const submission = intents.map((r) => {
      expect(r.status).toBe("accepted");
      expect(latest.accepted[r.delivery_id]).toBeTruthy();
      return (
        latest.accepted[r.delivery_id] -
        new Date(r.committed_reference).getTime()
      );
    });
    expect(planning.length).toBeGreaterThanOrEqual(104);
    expect(percentile(planning, 0.99)).toBeLessThan(10000);
    expect(percentile(submission, 0.99)).toBeLessThan(60000);
    expect(latest.discovery_sends).toBeGreaterThan(0);
    expect(latest.discovery_sends).toBeLessThan(5000);
    Object.assign(report, {
      checked_at: new Date().toISOString(),
      workload: {
        matching_recipients: 5000,
        simultaneous_message_posts: 100,
        message_authors: 4,
        duplicate_signed_callbacks: 20,
        one_payment_capture: true,
        one_security_notice: true,
        auth_mail_captured: true,
        discovery_email_submissions: latest.discovery_sends,
        essential_email_submissions: latest.essential_sends,
      },
      api: Object.fromEntries(
        Object.entries(metrics).map(([k, x]) => [k, summary(x)]),
      ),
      essential_planning: summary(planning),
      essential_submission_observed: summary(submission),
      worker_database_role: "pitchside_api",
      notes: [
        "Shared service rate limits remained enabled; no buckets were reset.",
        "Submission timing is the child observation of intercepted provider acceptance, sampled every200ms.",
        "Event created_at is a transaction timestamp, not an exact commit timestamp.",
        "Bulk email intentionally remains queued at the end; this tests essential completion during a nonempty bulk backlog.",
        "Disposable offline quota observations admit sends through the shared ledger; real account quota, sustained capacity and signed native delivery are not established.",
      ],
      status: "passed",
    });
  } catch (error) {
    report.status = "failed";
    report.checked_at = new Date().toISOString();
    report.failure_phase = phase;
    // Preserve bounded operational state before cleanup, without message
    // bodies, recipient addresses or raw provider errors.
    try {
      report.delivery_state = await rows(
        pool,
        "select email_queue_scope,status,error,count(*)::int count,max(email_capacity_deferrals) capacity_deferrals from private.deliveries where email_queue_scope=any($1::text[]) group by email_queue_scope,status,error order by email_queue_scope,status,error",
        [Object.values(sources).map((s) => s.email.scope)],
      );
      report.worker_counts = latest
        ? {
            essential_sends: latest.essential_sends,
            discovery_sends: latest.discovery_sends,
          }
        : null;
    } catch {
      report.diagnostics = "unavailable";
    }
    throw error;
  } finally {
    await stop();
    if (unrelated) {
      await unrelated.query("rollback");
      unrelated.release();
    }
    fs.rmSync(path, { force: true });
    await pool.query(
      `drop trigger if exists ${trigger} on private.outbox;drop function if exists private.${trigger}()`,
    );
    if (g) {
      await expect
        .poll(
          async () =>
            Number(
              (await one(
                pool,
                "select count(*)::int n from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id where j.user_id=$1 and d.status in('queued','sending')",
                [g!.people.requester.id],
              ))!.n,
            ),
          { timeout: 5000, interval: 50 },
        )
        .toBe(0);
      const authMail = await rows(
        pool,
        "select d.provider_id from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id where j.user_id=$1 and j.provider='mailpit'",
        [g.people.requester.id],
      );
      const messageIds = new Set(
        authMail.map((d) => d.provider_id?.replace(/^<|>$/g, "")),
      );
      const mailbox = await fetch(
        "http://127.0.0.1:55424/api/v1/search?" +
          new URLSearchParams({
            query: g.people.requester.email,
            limit: "100",
          }),
      ).then((r) => r.json());
      for (const mail of mailbox.messages)
        if (messageIds.has(mail.MessageID) && !captures.includes(mail.ID))
          captures.push(mail.ID);
      await pool.query("delete from private.auth_email_jobs where user_id=$1", [
        g.people.requester.id,
      ]);
    }
    if (f) {
      f.jobs = [
        ...new Set([
          ...f.jobs,
          ...(
            await rows(
              pool,
              "select id from public.jobs where owner_id=any($1::uuid[])",
              [[f.people.requester.id, g?.people.admin?.id].filter(Boolean)],
            )
          ).map((r) => r.id),
        ]),
      ];
      await cleanupRefundFixture(f, { providerProbeScopes: allScopes });
    }
    if (g) await cleanupRefundFixture(g);
    await bulk.cleanup();
    await capacityPolicy.cleanup();
    if (captures.length) await deleteLocalCaptures(captures);
    fs.mkdirSync("output/implementation", { recursive: true });
    fs.writeFileSync(
      "output/implementation/notification-load-local.json",
      JSON.stringify(report, null, 2) + "\n",
    );
    await pool.end();
  }
}, 180000);
