import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import { beforeAll, afterAll, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import { parse } from "dotenv";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { createNotificationRuntime } from "../apps/api/src/notification-runtime.ts";
import {
  runProviderProbe,
  providerProbeKey,
  type ProviderProbe,
} from "../apps/api/src/provider-probe-health.ts";
import { provisionalPolicy } from "../packages/contracts/src/policies.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import {
  pipelineConfiguration,
  pipelineProvider,
  type Stage,
} from "./helpers/notification-runtime-provider.ts";
let f: RefundFixture;
const scopes = new Set<string>(),
  runtimes: ReturnType<typeof createNotificationRuntime>[] = [];
const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(async () => {
  await capacityPolicy.setup();
  f = await createRefundFixture();
});
afterAll(async () => {
  await Promise.all(runtimes.map((r) => r.stop()));
  if (f) await cleanupRefundFixture(f, { providerProbeScopes: [...scopes] });
  await capacityPolicy.cleanup();
  await pool.end();
});
const failure = () =>
  Object.assign(new Error("PRIVATE provider diagnostic"), {
    code: "ECONNRESET",
  });
const health = (source: ProviderProbe) =>
  one(pool, "select * from private.provider_probe_health where source_key=$1", [
    providerProbeKey(source),
  ]);
const incident = (source: ProviderProbe) =>
  one(
    pool,
    "select * from private.operational_incidents where kind='ops.provider_outage' and source_key=$1",
    [providerProbeKey(source)],
  );
const events = (id: string, type: string) =>
  rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2",
    [id, type],
  );
function source(): ProviderProbe {
  const scope = `probe-${randomUUID()}`;
  scopes.add(scope);
  return { family: "work-queue", scope, role: "consumer" };
}
async function fail(s: ProviderProbe) {
  await expect(
    runProviderProbe(s, async () => {
      throw failure();
    }),
  ).rejects.toThrow("PRIVATE");
}
function runtime(kind: Stage) {
  const p = pipelineProvider(pipelineConfiguration());
  const scope =
    kind === "ses-feedback"
      ? p.feedback.scope
      : kind.startsWith("email-")
        ? p.email.scope
        : p.outbox.scope;
  scopes.add(scope);
  const source: ProviderProbe = {
    family: kind === "ses-feedback" ? "ses-feedback" : "work-queue",
    scope,
    role: kind.endsWith("publisher") ? "publisher" : "consumer",
  };
  const state = {
    mode: "healthy" as "healthy" | "network" | "server" | "throttle" | "wrong",
  };
  const offline = p.offline(kind),
    original = offline.requestHandler as any;
  const r = createNotificationRuntime(p.configuration(kind), {
    ...offline,
    requestHandler: {
      ...original,
      handle: async (request: any, options: any) => {
        const operation = String(request.headers["x-amz-target"] || "")
          .split(".")
          .pop();
        if (operation === "GetQueueAttributes") {
          if (state.mode === "network") throw failure();
          if (state.mode === "server" || state.mode === "throttle")
            return {
              response: {
                statusCode: state.mode === "server" ? 503 : 400,
                headers: { "content-type": "application/x-amz-json-1.0" },
                body: Buffer.from(
                  JSON.stringify({
                    __type:
                      state.mode === "server"
                        ? "ServiceUnavailable"
                        : "RequestThrottled",
                    message: "PRIVATE queue provider response",
                  }),
                ),
              },
            };
          if (state.mode === "wrong") {
            const result = await original.handle(request, options),
              body = JSON.parse(Buffer.from(result.response.body).toString());
            body.Attributes.QueueArn =
              "arn:aws:sqs:eu-west-1:999999999999:foreign";
            return {
              response: {
                ...result.response,
                body: Buffer.from(JSON.stringify(body)),
              },
            };
          }
        }
        return original.handle(request, options);
      },
    },
  });
  runtimes.push(r);
  return { r, state, source };
}
it.each([
  "outbox-publisher",
  "outbox-consumer",
  "email-publisher",
  "email-consumer",
  "ses-feedback",
] as Stage[])(
  "detects repeated verified preflight transport failures and recovery for %s",
  async (kind) => {
    const { r, state, source } = runtime(kind);
    state.mode = "network";
    for (let n = 0; n < provisionalPolicy.providerFailureThreshold - 1; n++)
      await r.runOnce();
    expect(await incident(source)).toBeUndefined();
    await r.runOnce();
    const opened = await incident(source);
    expect(opened).toMatchObject({
      status: "open",
      component: "worker",
      cycle: 1,
      source_service:
        kind === "ses-feedback"
          ? "email_feedback"
          : kind.startsWith("email-")
            ? "email_queue"
            : "notification_queue",
      source_role: source.role,
      source_operation: "preflight",
    });
    for (let n = 0; n < 3; n++) await r.runOnce();
    expect(await events(opened.id, "ops.provider_outage")).toHaveLength(1);
    state.mode = "wrong";
    await r.runOnce();
    expect((await incident(source)).status).toBe("open");
    state.mode = "healthy";
    await r.runOnce();
    expect((await incident(source)).status).toBe("recovered");
    expect(await events(opened.id, "ops.incident_recovered")).toHaveLength(1);
    expect(JSON.stringify(await health(source))).not.toMatch(
      /PRIVATE|arn:|amazonaws|123456/,
    );
  },
);
it("captures administrator outage and recovery email; HTTP503 and throttling are availability failures", async () => {
  const { r, state, source } = runtime("outbox-consumer");
  state.mode = "server";
  for (let n = 0; n < 3; n++) await r.runOnce();
  const row = await incident(source),
    event = (await events(row.id, "ops.provider_outage"))[0];
  expect(
    (await waitForNotificationCapture(event.id, f.people.admin.id)).delivery
      .href,
  ).toBe("/admin?tab=incidents");
  expect(
    await rows(
      pool,
      "select id from public.notifications where event_id=$1 and user_id=$2",
      [event.id, f.people.requester.id],
    ),
  ).toHaveLength(0);
  state.mode = "healthy";
  await r.runOnce();
  const recovery = (await events(row.id, "ops.incident_recovered"))[0];
  expect(
    (await waitForNotificationCapture(recovery.id, f.people.admin.id)).delivery
      .href,
  ).toBe("/admin?tab=incidents&filter=recovered");
  state.mode = "throttle";
  for (let n = 0; n < 3; n++) await r.runOnce();
  expect(await incident(source)).toMatchObject({ status: "open", cycle: 2 });
}, 30000);
it("preserves failure policy within a streak, resets separated failures, and requires success for recovery", async () => {
  const s = source();
  await fail(s);
  await pool.query(
    "update private.provider_probe_health set failure_threshold=2,window_seconds=60,policy_version='older-snapshot' where source_key=$1",
    [providerProbeKey(s)],
  );
  await fail(s);
  expect((await incident(s)).status).toBe("open");
  expect(await health(s)).toMatchObject({
    consecutive_failures: 2,
    policy_version: "older-snapshot",
  });
  await pool.query(
    "update private.provider_probe_health set last_failure_at=clock_timestamp()-interval '3 minutes' where source_key=$1",
    [providerProbeKey(s)],
  );
  await fail(s);
  expect(await health(s)).toMatchObject({
    consecutive_failures: 1,
    failure_threshold: 3,
    policy_version: provisionalPolicy.providerFailurePolicyVersion,
  });
  expect((await incident(s)).status).toBe("open");
  await runProviderProbe(s, async () => {});
  expect((await incident(s)).status).toBe("recovered");
  await fail(s);
  await pool.query(
    "update private.provider_probe_health set last_failure_at=clock_timestamp()-interval '3 minutes' where source_key=$1",
    [providerProbeKey(s)],
  );
  await fail(s);
  expect((await health(s)).consecutive_failures).toBe(1);
  expect((await incident(s)).status).toBe("recovered");
});
it("does not count permanent errors or policy validation as provider availability failures", async () => {
  const s = source();
  for (const error of [
    new Error("Policy mismatch"),
    Object.assign(new Error("PRIVATE permission"), {
      $metadata: { httpStatusCode: 403 },
      name: "AccessDenied",
    }),
    Object.assign(new Error("PRIVATE missing"), {
      $metadata: { httpStatusCode: 400 },
      name: "QueueDoesNotExist",
    }),
  ]) {
    for (let n = 0; n < 3; n++)
      await expect(
        runProviderProbe(s, async () => {
          throw error;
        }),
      ).rejects.toBe(error);
  }
  expect(await health(s)).toBeUndefined();
  expect(await incident(s)).toBeUndefined();
});
it.each([true, false])(
  "fences delayed older results; older failure=%s",
  async (olderFails) => {
    const s = source();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      ready = new Promise<void>((r) => (entered = r));
    const pending = runProviderProbe(s, async () => {
      entered();
      await gate;
      if (olderFails) throw failure();
    }).catch(() => {});
    try {
      await ready;
      if (olderFails) await runProviderProbe(s, async () => {});
      else for (let n = 0; n < 3; n++) await fail(s);
    } finally {
      release();
      await pending;
    }
    expect((await health(s)).consecutive_failures).toBe(olderFails ? 0 : 3);
    if (olderFails) expect(await incident(s)).toBeUndefined();
    else expect((await incident(s)).status).toBe("open");
  },
);
it("writes and emits through the restricted runtime role and denies authenticated direct access", async () => {
  const s = source(),
    script = `import {pool} from './apps/api/src/db.ts';import {runProviderProbe} from './apps/api/src/provider-probe-health.ts';try{for(let n=0;n<3;n++)try{await runProviderProbe(${JSON.stringify(s)},async()=>{throw Object.assign(new Error('synthetic'),{code:'ECONNRESET'})})}catch{}}finally{await pool.end()}`;
  await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...parse(fs.readFileSync(".env.local")),
        PITCHSIDE_DB_CONTEXT: "runtime",
      },
      timeout: 15000,
    },
  );
  expect((await incident(s)).status).toBe("open");
  await expect(
    transaction(async (db) => {
      await db.query("set local role authenticated");
      await db.query("select * from private.provider_probe_health");
    }),
  ).rejects.toThrow(/permission denied/);
});
