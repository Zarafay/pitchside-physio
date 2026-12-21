import { afterEach, it, expect, vi } from "vitest";
import { createWorkerSupervisor } from "../apps/api/src/worker-supervisor.ts";
import { createRuntimeShutdown } from "../apps/api/src/runtime-shutdown.ts";
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
afterEach(() => vi.useRealTimers());
it("does not overlap a slow task and independently runs healthy tasks", async () => {
  vi.useFakeTimers();
  const gate = deferred(),
    slow = vi.fn(() => gate.promise),
    fast = vi.fn(async () => {});
  const w = createWorkerSupervisor([
    { name: "slow", intervalMs: 10, run: slow },
    { name: "fast", intervalMs: 10, run: fast },
  ]);
  w.start({ immediate: true });
  await vi.advanceTimersByTimeAsync(45);
  expect(slow).toHaveBeenCalledTimes(1);
  expect(fast).toHaveBeenCalledTimes(5);
  gate.resolve();
  await vi.advanceTimersByTimeAsync(0);
  await w.stop();
  expect(w.snapshot().phase).toBe("stopped");
});
it("isolates failures and reporter errors, then records recovery without raw diagnostics", async () => {
  vi.useFakeTimers();
  let fail = true;
  const reporter = vi.fn(() => {
    throw Error("logger unavailable");
  });
  const w = createWorkerSupervisor(
    [
      {
        name: "bad",
        intervalMs: 10,
        run: async () => {
          if (fail) throw Error("private-provider-token");
        },
      },
      { name: "good", intervalMs: 10, run: async () => {} },
    ],
    reporter,
  );
  w.start({ immediate: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(reporter).toHaveBeenCalledWith("bad", {
    at: expect.any(Number),
    category: "unknown",
    stage: null,
  });
  expect(w.snapshot().tasks[1].completed).toBe(1);
  expect(JSON.stringify(w.snapshot())).not.toContain("private");
  fail = false;
  await vi.advanceTimersByTimeAsync(10);
  expect(w.snapshot().tasks[0]).toMatchObject({
    failed: 1,
    completed: 1,
    consecutiveFailures: 0,
  });
  await w.stop();
});
it("stops scheduling immediately and drains the exact current task before resolving", async () => {
  vi.useFakeTimers();
  const gate = deferred(),
    run = vi.fn(() => gate.promise);
  const w = createWorkerSupervisor([{ name: "work", intervalMs: 10, run }]);
  w.start({ immediate: true });
  await vi.advanceTimersByTimeAsync(0);
  let done = false;
  const stop = w.stop();
  void stop.then(() => (done = true));
  expect(w.stop()).toBe(stop);
  await vi.advanceTimersByTimeAsync(100);
  expect(done).toBe(false);
  expect(run).toHaveBeenCalledTimes(1);
  gate.resolve();
  await stop;
  expect(done).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(run).toHaveBeenCalledTimes(1);
  expect(() => w.start()).toThrow();
});
it("one-shot maintenance keeps order and proceeds after a rejected task", async () => {
  const order: string[] = [];
  const w = createWorkerSupervisor([
    {
      name: "first",
      intervalMs: 10,
      run: async () => {
        order.push("first");
        throw Error("failure");
      },
    },
    {
      name: "second",
      intervalMs: 10,
      run: async () => {
        order.push("second");
      },
    },
  ]);
  const result = await w.runOnce();
  expect(order).toEqual(["first", "second"]);
  expect(result.tasks.map((t) => [t.completed, t.failed])).toEqual([
    [0, 1],
    [1, 0],
  ]);
  await w.stop();
  await w.runOnce();
  expect(order).toHaveLength(2);
});
it("snapshots cannot mutate state and a duplicate start cannot add loops", async () => {
  const w = createWorkerSupervisor([
    { name: "work", intervalMs: 10, run: async () => {} },
  ]);
  const snap = w.snapshot();
  snap.tasks[0].failed = 999;
  expect(w.snapshot().tasks[0].failed).toBe(0);
  w.start();
  expect(() => w.start()).toThrow();
  await w.stop();
});
it("rejects duplicate, unsafe or unbounded task configurations before scheduling", () => {
  for (const tasks of [
    [{ name: "private token", intervalMs: 10, run: async () => {} }],
    [{ name: "a", intervalMs: 0, run: async () => {} }],
    [{ name: "a", intervalMs: 2147483648, run: async () => {} }],
    [
      { name: "a", intervalMs: 10, run: async () => {} },
      { name: "a", intervalMs: 10, run: async () => {} },
    ],
  ])
    expect(() => createWorkerSupervisor(tasks)).toThrow();
});
it("concurrent manual cycles share the running task instead of dispatching twice", async () => {
  const gate = deferred(),
    run = vi.fn(() => gate.promise);
  const w = createWorkerSupervisor([{ name: "work", intervalMs: 10, run }]);
  const a = w.runOnce(),
    b = w.runOnce();
  await Promise.resolve();
  expect(run).toHaveBeenCalledTimes(1);
  gate.resolve();
  await Promise.all([a, b]);
  await w.stop();
});
it("shutdown waits for both in-flight work and ingress before closing resources exactly once", async () => {
  const work = deferred(),
    http = deferred(),
    close = vi.fn(async () => {});
  const shutdown = createRuntimeShutdown({
    stopWorkers: () => work.promise,
    closeIngress: () => http.promise,
    closeResources: close,
  });
  const a = shutdown();
  expect(shutdown()).toBe(a);
  work.resolve();
  await Promise.resolve();
  expect(close).not.toHaveBeenCalled();
  http.resolve();
  expect(await a).toBe(true);
  expect(close).toHaveBeenCalledTimes(1);
});
it("a drain deadline returns failure without closing a database still in use", async () => {
  vi.useFakeTimers();
  const work = deferred(),
    close = vi.fn(async () => {}),
    report = vi.fn();
  const shutdown = createRuntimeShutdown({
    stopWorkers: () => work.promise,
    closeIngress: async () => {},
    closeResources: close,
    deadlineMs: 50,
    report,
  });
  const result = shutdown();
  await vi.advanceTimersByTimeAsync(50);
  expect(await result).toBe(false);
  expect(close).not.toHaveBeenCalled();
  expect(report).toHaveBeenCalledWith("deadline");
  work.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(close).not.toHaveBeenCalled();
});
it("a synchronous drain failure still closes ingress and never closes resources early", async () => {
  const ingress = vi.fn(async () => {}),
    close = vi.fn(async () => {}),
    report = vi.fn();
  const shutdown = createRuntimeShutdown({
    stopWorkers: () => {
      throw Error("private-secret");
    },
    closeIngress: ingress,
    closeResources: close,
    report,
  });
  expect(await shutdown()).toBe(false);
  expect(ingress).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  expect(report.mock.calls).toEqual([["drain"]]);
});
it("resource cleanup failure is non-success and redacted", async () => {
  const report = vi.fn();
  expect(
    await createRuntimeShutdown({
      stopWorkers: async () => {},
      closeIngress: async () => {},
      closeResources: async () => {
        throw Error("database-url");
      },
      report,
    })(),
  ).toBe(false);
  expect(report.mock.calls).toEqual([["resources"]]);
});
it("bounds resource cleanup too and tolerates a failed shutdown reporter", async () => {
  vi.useFakeTimers();
  const cleanup = deferred();
  const shutdown = createRuntimeShutdown({
    stopWorkers: async () => {},
    closeIngress: async () => {},
    closeResources: () => cleanup.promise,
    deadlineMs: 50,
    report: () => {
      throw Error("logger");
    },
  });
  const result = shutdown();
  await vi.advanceTimersByTimeAsync(50);
  expect(await result).toBe(false);
  cleanup.resolve();
  await vi.advanceTimersByTimeAsync(0);
});
it("rejects invalid shutdown deadlines", () => {
  for (const deadlineMs of [0, NaN, 300001])
    expect(() =>
      createRuntimeShutdown({
        stopWorkers: async () => {},
        closeIngress: async () => {},
        closeResources: async () => {},
        deadlineMs,
      }),
    ).toThrow();
});
