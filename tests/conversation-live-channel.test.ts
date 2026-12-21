import { test } from "vitest";
import assert from "node:assert/strict";
import {
  createConversationChannel,
  type ConversationChannelAccess,
} from "../apps/api/src/conversation-live-channel.ts";
const drain = async () => {
  for (let n = 0; n < 8; n++) await Promise.resolve();
};
function setup(overrides: Partial<ConversationChannelAccess> = {}) {
  let time = 0,
    timer = 0,
    releases = 0,
    checks = 0;
  let allowed = true;
  const sent: string[] = [],
    closed: number[] = [];
  const timers = new Map<number, { fn: () => void; at: number }>();
  const socket = {
    bufferedAmount: 0,
    send: (data: string) => {
      sent.push(data);
    },
    close: (code: number) => {
      closed.push(code);
    },
  };
  const channel = createConversationChannel({
    socket,
    access: {
      redeem: async () => true,
      withAccess: async (enqueue) => {
        ++checks;
        if (allowed) enqueue();
        return allowed;
      },
      release: async () => {
        ++releases;
      },
      ...overrides,
    },
    now: () => time,
    schedule: (fn, ms) => {
      timers.set(++timer, { fn, at: time + ms });
      return timer;
    },
    cancel: (id) => {
      timers.delete(id as number);
    },
  });
  async function advance(ms: number) {
    const target = time + ms;
    for (let n = 0; n < 100; n++) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > target) break;
      time = next[1].at;
      timers.delete(next[0]);
      next[1].fn();
      await drain();
    }
    time = target;
    await drain();
  }
  const subscribe = async () => {
    channel.receive(
      JSON.stringify({ type: "subscribe", ticket: "b".repeat(43) }),
    );
    await drain();
  };
  return {
    channel,
    subscribe,
    advance,
    sent,
    closed,
    timers,
    socket,
    checks: () => checks,
    releases: () => releases,
    revoke: () => {
      allowed = false;
    },
  };
}

test("no readiness is emitted until both redemption and current access succeed", async () => {
  const h = setup();
  assert.equal(h.sent.length, 0);
  await h.subscribe();
  assert.deepEqual(h.sent, ['{"type":"ready"}']);
  assert.equal(h.checks(), 1);
  h.channel.stop();
  await h.channel.settled();
  assert.equal(h.releases(), 1);
  assert.equal(h.timers.size, 0);
});

test("revocation after connection prevents the next invalidation enqueue", async () => {
  const h = setup();
  await h.subscribe();
  h.revoke();
  h.channel.invalidate();
  await h.advance(25);
  assert.deepEqual(h.sent, ['{"type":"ready"}']);
  assert.deepEqual(h.closed, [4403]);
  assert.equal(h.timers.size, 0);
  assert.equal(h.releases(), 1);
});

test("invalidation bursts coalesce without buffering their contents", async () => {
  const h = setup();
  await h.subscribe();
  for (let n = 0; n < 10000; n++) h.channel.invalidate();
  assert.equal(h.timers.size, 2);
  await h.advance(25);
  assert.deepEqual(h.sent, ['{"type":"ready"}', '{"type":"invalidate"}']);
  assert.equal(h.checks(), 2);
  h.channel.stop();
});

test("a hint arriving during authorization is retained for a later bounded flush", async () => {
  let calls = 0,
    finish!: () => void;
  const h = setup({
    withAccess: async (enqueue) => {
      if (++calls === 2)
        await new Promise<void>((done) => {
          finish = done;
        });
      enqueue();
      return true;
    },
  });
  await h.subscribe();
  h.channel.invalidate();
  await h.advance(25);
  h.channel.invalidate();
  finish();
  await drain();
  await h.advance(25);
  assert.deepEqual(h.sent, [
    '{"type":"ready"}',
    '{"type":"invalidate"}',
    '{"type":"invalidate"}',
  ]);
  h.channel.stop();
});

test("a closed socket cannot receive an enqueue after an authorization wait", async () => {
  let calls = 0,
    finish!: () => void;
  const h = setup({
    withAccess: async (enqueue) => {
      if (++calls === 2)
        await new Promise<void>((done) => {
          finish = done;
        });
      enqueue();
      return true;
    },
  });
  await h.subscribe();
  h.channel.invalidate();
  await h.advance(25);
  h.channel.stop();
  finish();
  await drain();
  assert.deepEqual(h.sent, ['{"type":"ready"}']);
  assert.equal(h.timers.size, 0);
});

test("idle clients must answer heartbeats and silent clients are disconnected", async () => {
  const h = setup();
  await h.subscribe();
  await h.advance(15025);
  assert.equal(h.sent.at(-1), '{"type":"heartbeat"}');
  h.channel.receive('{"type":"pong"}');
  await h.advance(45000);
  assert.deepEqual(h.closed, [1013]);
  assert.equal(h.timers.size, 0);
});

test("heartbeat rechecks permission even when no new messages arrive", async () => {
  const h = setup();
  await h.subscribe();
  h.revoke();
  await h.advance(15025);
  assert.deepEqual(h.sent, ['{"type":"ready"}']);
  assert.deepEqual(h.closed, [4403]);
});

test("backpressure closes instead of retaining an unbounded outgoing queue", async () => {
  const h = setup();
  await h.subscribe();
  h.socket.bufferedAmount = 32769;
  h.channel.invalidate();
  await h.advance(25);
  assert.deepEqual(h.sent, ['{"type":"ready"}']);
  assert.deepEqual(h.closed, [1013]);
});

test("a stalled redemption expires; late completion releases its newly associated lease", async () => {
  let finish!: (allowed: boolean) => void;
  const h = setup({
    redeem: () =>
      new Promise((done) => {
        finish = done;
      }),
  });
  await h.subscribe();
  await h.advance(10000);
  assert.deepEqual(h.closed, [1008]);
  assert.equal(h.releases(), 1);
  finish(true);
  await drain();
  assert.equal(h.releases(), 2);
  assert.equal(h.sent.length, 0);
});

test("a denied ticket releases the reservation without checking topic access", async () => {
  const h = setup({ redeem: async () => false });
  await h.subscribe();
  assert.deepEqual(h.closed, [4403]);
  assert.equal(h.checks(), 0);
  assert.equal(h.sent.length, 0);
});

test("unavailable authorization closes for reconnect without exposing raw error text", async () => {
  const h = setup({
    withAccess: async () => {
      throw new Error("secret/provider/detail");
    },
  });
  await h.subscribe();
  assert.deepEqual(h.closed, [1013]);
  assert.equal(h.sent.length, 0);
});

for (const data of [
  "null",
  "[]",
  "{}",
  '{"type":"pong"}',
  '{"type":"subscribe","ticket":"short"}',
  "x".repeat(257),
]) {
  test(`rejects malformed first frame ${data.slice(0, 30)}`, async () => {
    const h = setup();
    h.channel.receive(data);
    await drain();
    assert.deepEqual(h.closed, [1008]);
    assert.equal(h.sent.length, 0);
    assert.equal(h.timers.size, 0);
  });
}

test("client frame floods terminate before consuming more authorization work", async () => {
  const h = setup();
  await h.subscribe();
  for (let n = 0; n < 1000; n++) h.channel.receive('{"type":"pong"}');
  assert.deepEqual(h.closed, [1008]);
  assert.equal(h.checks(), 1);
  assert.equal(h.sent.length, 1);
});
