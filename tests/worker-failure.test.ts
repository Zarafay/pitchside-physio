import { it, expect } from "vitest";
import { createWorkerSupervisor } from "../apps/api/src/worker-supervisor.ts";
import {
  describeWorkerFailure,
  withWorkerStage,
} from "../apps/api/src/worker-failure.ts";

it("keeps a timestamped safe diagnostic after recovery and isolates reporter/snapshot mutation", async () => {
  let fails = true;
  const reports: unknown[] = [];
  const w = createWorkerSupervisor(
    [
      {
        name: "scheduling",
        intervalMs: 10,
        run: () =>
          withWorkerStage("booking-notices", async () => {
            if (fails)
              throw Object.assign(
                new Error("PRIVATE recipient and provider credential"),
                {
                  code: "40P01",
                  detail: "PRIVATE SQL",
                  stack: "PRIVATE stack",
                },
              );
          }),
      },
    ],
    (name, failure) => {
      reports.push({ name, ...failure });
      failure.category = "unknown";
      failure.stage = null;
      throw Error("PRIVATE logger unavailable");
    },
  );
  await w.runOnce();
  const failed = w.snapshot().tasks[0];
  expect(failed).toMatchObject({
    failed: 1,
    consecutiveFailures: 1,
    lastFailure: {
      at: expect.any(Number),
      category: "database_deadlock",
      stage: "booking-notices",
    },
  });
  failed.lastFailure!.stage = null;
  expect(w.snapshot().tasks[0].lastFailure!.stage).toBe("booking-notices");
  fails = false;
  await w.runOnce();
  const recovered = w.snapshot().tasks[0];
  expect(recovered).toMatchObject({
    failed: 1,
    completed: 1,
    consecutiveFailures: 0,
    lastFailure: { category: "database_deadlock", stage: "booking-notices" },
  });
  expect(recovered.lastSucceededAt).toBeGreaterThanOrEqual(
    recovered.lastFailure!.at,
  );
  expect(JSON.stringify({ reports, state: w.snapshot() })).not.toMatch(
    /PRIVATE|recipient|credential|stack|detail/,
  );
  await w.stop();
});

it("keeps the innermost stage, preserves the original cause and never retries work", async () => {
  let count = 0;
  const original = Object.assign(Error("PRIVATE statement"), { code: "23503" });
  let thrown: any;
  try {
    await withWorkerStage("booking-and-opportunity-transaction", () =>
      withWorkerStage("credential-notices", async () => {
        count++;
        throw original;
      }),
    );
  } catch (error) {
    thrown = error;
  }
  expect(count).toBe(1);
  expect(thrown.cause).toBe(original);
  expect(describeWorkerFailure(thrown)).toMatchObject({
    category: "database_constraint",
    stage: "credential-notices",
  });
  expect(
    await withWorkerStage("account-export-expiry", async () => original),
  ).toBe(original);
  await expect(
    withWorkerStage("PRIVATE" as any, async () => {
      count++;
    }),
  ).rejects.toThrow("Unknown worker stage");
  expect(count).toBe(1);
});

it("does not trust arbitrary stages, messages, causes, inherited keys or throwing error properties", async () => {
  const values: unknown[] = [
    null,
    undefined,
    "PRIVATE",
    42,
    { message: "40P01 PRIVATE", stage: "booking-notices" },
    { code: "constructor", stage: "PRIVATE" },
    { code: "toString" },
    { cause: { code: "40P01", message: "PRIVATE" } },
    new Proxy(
      {},
      {
        get() {
          throw Error("PRIVATE getter");
        },
        getPrototypeOf() {
          throw Error("PRIVATE prototype");
        },
      },
    ),
  ];
  for (const error of values) {
    const result = describeWorkerFailure(error);
    expect(result).toEqual({
      at: expect.any(Number),
      category: "unknown",
      stage: null,
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
  }
  let hostile: unknown;
  try {
    await withWorkerStage("advert-reminders", async () => {
      throw values.at(-1);
    });
  } catch (error) {
    hostile = error;
  }
  expect(describeWorkerFailure(hostile)).toMatchObject({
    category: "unknown",
    stage: "advert-reminders",
  });
  let wrapped: any;
  try {
    await withWorkerStage("advert-reminders", async () => {
      throw "PRIVATE";
    });
  } catch (error) {
    wrapped = error;
  }
  wrapped.stage = "PRIVATE";
  expect(describeWorkerFailure(wrapped).stage).toBeNull();
});

it("classifies transport/service failures without copying untrusted codes or treating cancellation as a timeout", () => {
  for (const [error, category] of [
    [{ code: "ECONNRESET", message: "PRIVATE" }, "transport_unavailable"],
    [{ code: "ETIMEDOUT", message: "PRIVATE" }, "transport_timeout"],
    [{ name: "AbortError", message: "PRIVATE" }, "operation_cancelled"],
    [
      { $metadata: { httpStatusCode: 503 }, message: "PRIVATE" },
      "provider_unavailable",
    ],
    [
      { $metadata: { httpStatusCode: 429 }, message: "PRIVATE" },
      "provider_unavailable",
    ],
    [
      { $metadata: { httpStatusCode: 403 }, message: "PRIVATE" },
      "provider_rejected",
    ],
    [{ $metadata: { httpStatusCode: "503" }, code: "PRIVATE" }, "unknown"],
    [{ code: "57014" }, "database_cancelled"],
    [{ code: "40001" }, "database_serialization"],
    [{ code: "08006" }, "database_connection"],
    [{ code: "57P03" }, "database_unavailable"],
  ] as const)
    expect(describeWorkerFailure(error)).toEqual({
      at: expect.any(Number),
      category,
      stage: null,
    });
});
