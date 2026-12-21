import { offlineEmailCapacityPolicy } from "./helpers/email-capacity-policy.ts";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { createWorkSqs } from "../apps/api/src/work-sqs.ts";
import {
  providerProbeKey,
  runProviderOperation,
  type ProviderProbe,
} from "../apps/api/src/provider-probe-health.ts";
import {
  pipelineConfiguration,
  pipelineProvider,
} from "./helpers/notification-runtime-provider.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
let f: RefundFixture;
const scopes = new Set<string>(),
  clients: ReturnType<typeof createWorkSqs>[] = [];
const capacityPolicy = offlineEmailCapacityPolicy();
beforeAll(async () => {
  await capacityPolicy.setup();
  f = await createRefundFixture();
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  clients.forEach((c) => c.close());
  if (f) await cleanupRefundFixture(f, { providerProbeScopes: [...scopes] });
  await capacityPolicy.cleanup();
  await pool.end();
});
function fixture(role: "publisher" | "consumer") {
  const p = pipelineProvider(pipelineConfiguration()),
    scope = p.outbox.scope;
  scopes.add(scope);
  const state = {
    failedOperation: "",
    malformed: false,
    claim: true,
    outcome: "applied",
    consumeError: false,
    afterResponse: null as null | (() => void),
  };
  const calls: string[] = [],
    completed: (string | null)[] = [];
  const offline = p.offline(
      role === "publisher" ? "outbox-publisher" : "outbox-consumer",
    ),
    base = offline.requestHandler;
  const hooks = {
    claim: async () => (state.claim ? { id: "pointer" } : null),
    start: async () => true,
    body: () => '{"synthetic":"pointer"}',
    finish: async (_: unknown, id: string | null) => {
      completed.push(id);
      return true;
    },
    consume: async () => {
      if (state.consumeError)
        throw Object.assign(new Error("PRIVATE domain database failure"), {
          code: "ECONNRESET",
        });
      return state.outcome;
    },
  };
  const c = createWorkSqs(p.outbox, role, hooks, {
    ...offline,
    requestHandler: {
      ...base,
      handle: async (req: any, options: any) => {
        const operation = String(req.headers["x-amz-target"] || "identity")
          .split(".")
          .pop()!;
        calls.push(operation);
        if (state.failedOperation === operation)
          return {
            response: {
              statusCode: 503,
              headers: { "content-type": "application/x-amz-json-1.0" },
              body: Buffer.from(
                JSON.stringify({
                  __type: "ServiceUnavailable",
                  message: "PRIVATE service failure",
                }),
              ),
            },
          };
        const response = await (base as any).handle(req, options);
        if (operation === "SendMessage" && state.malformed) {
          const body = JSON.parse(
            Buffer.from(response.response.body).toString(),
          );
          delete body.MessageId;
          response.response.body = Buffer.from(JSON.stringify(body));
        }
        if (operation === "SendMessage") state.afterResponse?.();
        return response;
      },
    },
  });
  clients.push(c);
  const source = (operation: ProviderProbe["operation"]): ProviderProbe => ({
    family: "work-queue",
    scope,
    role,
    operation,
  });
  const incident = (operation: ProviderProbe["operation"]) =>
    one(
      pool,
      "select * from private.operational_incidents where kind='ops.provider_outage' and source_key=$1",
      [providerProbeKey(source(operation))],
    );
  return { c, p, state, calls, completed, source, incident };
}
it("keeps failing publication separate from healthy preflight and idle cycles, then captures recovery", async () => {
  const x = fixture("publisher");
  x.state.failedOperation = "SendMessage";
  for (let i = 0; i < 3; i++)
    expect(await x.c.publishNext()).toBe("retry_or_held");
  const row = await x.incident("publish");
  expect(row.status).toBe("open");
  expect(await x.incident("preflight")).toBeUndefined();
  const events = await rows(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='ops.provider_outage'",
    [row.id],
  );
  expect(events).toHaveLength(1);
  await waitForNotificationCapture(events[0].id, f.people.admin.id);
  x.state.claim = false;
  expect(await x.c.publishNext()).toBe("idle");
  expect((await x.incident("publish")).status).toBe("open");
  x.state.claim = true;
  x.state.failedOperation = "";
  expect(await x.c.publishNext()).toBe("published");
  expect((await x.incident("publish")).status).toBe("recovered");
  const recovery = await one(
    pool,
    "select id from private.outbox where resource_id=$1 and event_type='ops.incident_recovered'",
    [row.id],
  );
  expect(
    (await waitForNotificationCapture(recovery.id, f.people.admin.id)).delivery
      .href,
  ).toContain("filter=recovered");
  expect(x.calls.filter((op) => op === "SendMessage")).toHaveLength(4);
}, 30000);
it("does not recover publishing on a malformed acceptance and never retries IO inside health tracking", async () => {
  const x = fixture("publisher");
  x.state.failedOperation = "SendMessage";
  for (let i = 0; i < 3; i++) await x.c.publishNext();
  x.state.failedOperation = "";
  x.state.malformed = true;
  expect(await x.c.publishNext()).toBe("retry_or_held");
  expect((await x.incident("publish")).status).toBe("open");
  expect(x.completed).toEqual([null, null, null, null]);
  expect(x.calls.filter((op) => op === "SendMessage")).toHaveLength(4);
});
it("detects failing receive independently and allows a valid empty poll to recover", async () => {
  const x = fixture("consumer");
  x.state.failedOperation = "ReceiveMessage";
  for (let i = 0; i < 3; i++) await expect(x.c.poll()).rejects.toThrow();
  expect((await x.incident("receive")).status).toBe("open");
  expect(await x.incident("preflight")).toBeUndefined();
  x.state.failedOperation = "";
  expect((await x.c.poll()).received).toBe(0);
  expect((await x.incident("receive")).status).toBe("recovered");
});
it.each([
  ["acknowledge", "DeleteMessage", "applied"],
  ["defer", "ChangeMessageVisibility", "busy"],
] as const)(
  "tracks %s failures without successful receive clearing them",
  async (operation, sdk, outcome) => {
    const x = fixture("consumer");
    x.p.enqueue(x.p.outbox.queueUrl, "synthetic-pointer");
    x.state.outcome = outcome;
    x.state.failedOperation = sdk;
    for (let i = 0; i < 3; i++) expect((await x.c.poll()).failed).toBe(1);
    const row = await x.incident(operation);
    expect(row.status).toBe("open");
    expect(await x.incident("receive")).toBeUndefined();
    for (let i = 0; i < 3; i++) await x.c.poll();
    expect(
      await rows(
        pool,
        "select id from private.outbox where resource_id=$1 and event_type='ops.provider_outage'",
        [row.id],
      ),
    ).toHaveLength(1);
    x.state.failedOperation = "";
    expect((await x.c.poll()).failed).toBe(0);
    expect((await x.incident(operation)).status).toBe("recovered");
  },
);
it("does not misclassify domain-processing failures as provider outages", async () => {
  const x = fixture("consumer");
  x.p.enqueue(x.p.outbox.queueUrl, "synthetic-pointer");
  x.state.consumeError = true;
  for (let i = 0; i < 4; i++) expect((await x.c.poll()).failed).toBe(1);
  expect(await x.incident("receive")).toBeUndefined();
  expect(await x.incident("acknowledge")).toBeUndefined();
  expect(x.calls).not.toContain("DeleteMessage");
});
it("preserves an accepted provider result and publication completion when observation storage fails", async () => {
  const x = fixture("publisher"),
    warn = vi.spyOn(console, "error").mockImplementation(() => {});
  x.state.afterResponse = () => {
    vi.spyOn(pool, "connect").mockRejectedValueOnce(
      new Error("PRIVATE database URL"),
    );
  };
  expect(await x.c.publishNext()).toBe("published");
  expect(x.completed).toHaveLength(1);
  expect(x.completed[0]).toBeTruthy();
  expect(x.calls.filter((op) => op === "SendMessage")).toHaveLength(1);
  expect(warn.mock.calls).toEqual([
    ["Provider health observation unavailable"],
  ]);
});
it.each([true, false])(
  "preserves the exact operation outcome when observation sequence allocation fails; success=%s",
  async (success) => {
    const x = fixture("publisher"),
      value = { id: "accepted" },
      error = Object.assign(new Error("PRIVATE provider"), {
        code: "ECONNRESET",
      }),
      run = vi.fn(async () => {
        if (!success) throw error;
        return value;
      }),
      warn = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(pool, "query").mockRejectedValueOnce(
      new Error("PRIVATE database URL"),
    );
    const result = runProviderOperation(x.source("publish"), run);
    if (success) await expect(result).resolves.toBe(value);
    else await expect(result).rejects.toBe(error);
    expect(run).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([
      ["Provider health observation unavailable"],
    ]);
  },
);
it("bounds health-lock contention without losing an accepted publication", async () => {
  const x = fixture("publisher"),
    blocker = await pool.connect(),
    warn = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await blocker.query("begin");
    await blocker.query(
      "select pg_advisory_xact_lock(hashtextextended($1,0))",
      [`provider-probe:${providerProbeKey(x.source("publish"))}`],
    );
    expect(await x.c.publishNext()).toBe("published");
    expect(x.completed[0]).toBeTruthy();
    expect(x.calls.filter((op) => op === "SendMessage")).toHaveLength(1);
    expect(warn.mock.calls).toEqual([
      ["Provider health observation unavailable"],
    ]);
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
}, 5000);
