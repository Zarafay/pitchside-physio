import { test } from "vitest";
import assert from "node:assert/strict";
import {
  connectConversation,
  type ConversationSocket,
} from "../packages/contracts/src/conversation-live.ts";

const capability = "a".repeat(43);
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
function harness(
  ticket: () => Promise<{ ticket: string }> = async () => ({
    ticket: capability,
  }),
) {
  let next = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const states: string[] = [];
  const sockets: Array<
    ConversationSocket & { sent: string[]; closed: boolean }
  > = [];
  let invalidations = 0;
  const dispose = connectConversation({
    ticket,
    socket: () => {
      const socket = {
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        sent: [] as string[],
        closed: false,
        send(data: string) {
          this.sent.push(data);
        },
        close() {
          this.closed = true;
        },
      };
      sockets.push(socket);
      return socket;
    },
    state: (state) => states.push(state),
    invalidate: () => ++invalidations,
    random: () => 1,
    schedule: (fn, ms) => {
      timers.set(++next, { fn, ms });
      return next;
    },
    cancel: (id) => {
      timers.delete(id as number);
    },
  });
  const frame = (type: string) =>
    sockets.at(-1)!.onmessage?.({ data: JSON.stringify({ type }) });
  const runTimer = (ms: number) => {
    const item = [...timers].find(([, t]) => t.ms === ms);
    assert.ok(item, `Expected ${ms}ms timer`);
    timers.delete(item[0]);
    item[1].fn();
  };
  return {
    timers,
    states,
    sockets,
    dispose,
    frame,
    runTimer,
    invalidations: () => invalidations,
  };
}

test("sends one-use capability only in the first frame and refetches on readiness/invalidation", async () => {
  const h = harness();
  await flush();
  assert.equal(h.sockets.length, 1);
  h.sockets[0].onopen!();
  assert.deepEqual(JSON.parse(h.sockets[0].sent[0]), {
    type: "subscribe",
    ticket: capability,
  });
  h.frame("ready");
  h.frame("invalidate");
  assert.deepEqual(h.states, ["connecting", "connected"]);
  assert.equal(h.invalidations(), 2);
  h.frame("heartbeat");
  assert.equal(h.sockets[0].sent[1], '{"type":"pong"}');
  assert.equal(h.timers.size, 1);
  h.dispose();
  assert.equal(h.timers.size, 0);
});

test("disposal fences a delayed ticket and creates no socket", async () => {
  let resolve!: (value: { ticket: string }) => void;
  const h = harness(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  h.dispose();
  resolve({ ticket: capability });
  await flush();
  assert.equal(h.sockets.length, 0);
  assert.equal(h.timers.size, 0);
});

test("old callbacks cannot change state or acknowledge anything after connection replacement", async () => {
  const h = harness();
  await flush();
  h.frame("ready");
  const oldFrame = h.sockets[0].onmessage!;
  const oldClose = h.sockets[0].onclose!;
  h.sockets[0].onerror!();
  assert.equal(h.sockets[0].closed, true);
  h.runTimer(500);
  await flush();
  h.frame("ready");
  const before = h.invalidations();
  oldFrame({ data: '{"type":"invalidate"}' });
  oldClose({ code: 4403 });
  assert.equal(h.invalidations(), before);
  assert.equal(h.states.at(-1), "connected");
  h.dispose();
});

for (const status of [401, 403, 404, 412])
  test(`HTTP ${status} ends reconnects without exposing failure details`, async () => {
    const h = harness(async () => {
      throw Object.assign(new Error("private-provider-text"), { status });
    });
    await flush();
    assert.deepEqual(h.states, ["connecting", "denied"]);
    assert.equal(h.sockets.length, 0);
    assert.equal(h.timers.size, 0);
    h.dispose();
  });

test("scope denial while connected closes the socket and cancels watchdog without retry", async () => {
  const h = harness();
  await flush();
  h.frame("ready");
  h.frame("denied");
  assert.equal(h.states.at(-1), "denied");
  assert.equal(h.sockets[0].closed, true);
  assert.equal(h.timers.size, 0);
  h.dispose();
});

test("transport failures use bounded backoff and disposal cancels the retry", async () => {
  const h = harness(async () => {
    throw Object.assign(new Error("unavailable"), { status: 503 });
  });
  for (const delay of [500, 1000, 2000, 4000, 8000, 15000, 15000]) {
    await flush();
    assert.equal(h.states.at(-1), "reconnecting");
    h.runTimer(delay);
  }
  await flush();
  h.dispose();
  assert.equal(h.timers.size, 0);
});

test("handshake watchdog expires and late readiness cannot revive it", async () => {
  const h = harness();
  await flush();
  const oldFrame = h.sockets[0].onmessage!;
  h.runTimer(10000);
  oldFrame({ data: '{"type":"ready"}' });
  assert.equal(h.invalidations(), 0);
  assert.equal(h.states.at(-1), "reconnecting");
  h.dispose();
});

test("silent connections time out and refetch missed changes on a new handshake", async () => {
  const h = harness();
  await flush();
  h.frame("ready");
  h.runTimer(45000);
  h.runTimer(500);
  await flush();
  h.frame("ready");
  assert.equal(h.invalidations(), 2);
  assert.equal(h.sockets.length, 2);
  h.dispose();
});

for (const data of [
  '{"type":"invalidate"}',
  '{"type":"ready","body":"unexpected"}',
  "x".repeat(129),
  "null",
  "[]",
  "invalid",
]) {
  test(`malformed/out-of-order first frame is fenced: ${data.slice(0, 35)}`, async () => {
    const h = harness();
    await flush();
    h.sockets[0].onmessage!({ data });
    assert.equal(h.invalidations(), 0);
    assert.equal(h.states.at(-1), "reconnecting");
    h.dispose();
  });
}

test("late HTTP result after ticket watchdog cannot open a second connection", async () => {
  let resolve!: (value: { ticket: string }) => void;
  const h = harness(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  h.runTimer(25000);
  resolve({ ticket: capability });
  await flush();
  assert.equal(h.sockets.length, 0);
  assert.equal(h.states.at(-1), "reconnecting");
  h.dispose();
});

test("synchronous scope disposal during a state callback cannot refetch or schedule a retry", async () => {
  for (const disposeAt of ["connected", "reconnecting"]) {
    let invalidations = 0;
    let socket!: ConversationSocket;
    const timers = new Set<unknown>();
    const dispose = connectConversation({
      ticket: async () => ({ ticket: capability }),
      socket: () =>
        (socket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send() {},
          close() {},
        }),
      state: (value) => {
        if (value === disposeAt) dispose();
      },
      invalidate: () => {
        ++invalidations;
      },
      schedule: (fn) => {
        timers.add(fn);
        return fn;
      },
      cancel: (handle) => {
        timers.delete(handle);
      },
    });
    await flush();
    if (disposeAt === "connected")
      socket.onmessage!({ data: '{"type":"ready"}' });
    else socket.onerror!();
    assert.equal(invalidations, 0);
    assert.equal(timers.size, 0);
  }
});
