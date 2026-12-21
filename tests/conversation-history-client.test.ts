import { afterEach, expect, it, vi } from "vitest";
import { createConversationHistory } from "../packages/contracts/src/conversation-history.ts";
import type { ConversationLiveOptions } from "../packages/contracts/src/conversation-live.ts";
const stores: ReturnType<typeof createConversationHistory>[] = [];
afterEach(() => {
  stores.forEach((s) => s.stop());
  stores.length = 0;
  vi.useRealTimers();
});
const deferred = () => {
  let resolve!: (v: any) => void, reject!: (e: any) => void;
  const promise = new Promise<any>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const data = (id = "one") => ({
  conversation: { id: "thread" },
  messages: [{ id, mine: false, read: false, status: "released" }],
  next_cursor: "older",
});
function fixture(
  request = vi.fn().mockResolvedValue(data()),
  path = "/v1/conversations/thread/messages",
) {
  let live!: ConversationLiveOptions;
  const disposed = vi.fn();
  const store = createConversationHistory({
    request,
    thread: "thread",
    path,
    socket: () => {
      throw Error("Injected transport only");
    },
    connect: (options) => {
      live = options;
      options.state("connecting");
      return disposed;
    },
  });
  stores.push(store);
  store.start();
  return {
    store,
    request,
    disposed,
    get live() {
      return live;
    },
    ready: () => {
      live.state("connected");
      live.invalidate();
    },
  };
}
it("fetches only after readiness and coalesces a burst without losing an invalidation during a fetch", async () => {
  const first = deferred(),
    second = deferred();
  const f = fixture(
    vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise),
  );
  expect(f.request).not.toHaveBeenCalled();
  f.ready();
  f.live.invalidate();
  f.live.invalidate();
  expect(f.request).toHaveBeenCalledTimes(1);
  first.resolve(data());
  await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(2));
  second.resolve(data("two"));
  await vi.waitFor(() =>
    expect(f.store.getSnapshot().data.messages[0].id).toBe("two"),
  );
});
it("clears private history immediately on disconnection and rejects a late previous-connection fetch", async () => {
  const old = deferred(),
    fresh = deferred();
  const f = fixture(
    vi
      .fn()
      .mockResolvedValueOnce(data())
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(fresh.promise),
  );
  f.ready();
  await vi.waitFor(() => expect(f.store.getSnapshot().data).not.toBeNull());
  f.live.invalidate();
  f.live.state("reconnecting");
  expect(f.store.getSnapshot().data).toBeNull();
  f.ready();
  old.resolve(data("old"));
  await Promise.resolve();
  expect(f.store.getSnapshot().data).toBeNull();
  fresh.resolve(data("fresh"));
  await vi.waitFor(() =>
    expect(f.store.getSnapshot().data.messages[0].id).toBe("fresh"),
  );
});
it("disposal fences history and receipt callbacks, and restart requires fresh authorized data", async () => {
  const receipt = deferred(),
    fresh = deferred();
  const f = fixture(
    vi
      .fn()
      .mockResolvedValueOnce(data())
      .mockReturnValueOnce(receipt.promise)
      .mockReturnValueOnce(fresh.promise),
  );
  f.ready();
  await vi.waitFor(() => expect(f.store.getSnapshot().data).not.toBeNull());
  const read = f.store.acknowledge(["one"]);
  const old = f.live;
  f.store.stop();
  expect(f.store.getSnapshot().data).toBeNull();
  f.store.start();
  f.ready();
  receipt.resolve({ acknowledged: 1 });
  await read;
  old.state("connected");
  old.invalidate();
  expect(f.store.getSnapshot().data).toBeNull();
  fresh.resolve(data());
  await vi.waitFor(() =>
    expect(f.store.getSnapshot().data.messages[0].read).toBe(false),
  );
  expect(f.request).toHaveBeenCalledTimes(3);
});
it("acknowledges only visible requested messages eligible in the current page and coalesces duplicate receipts", async () => {
  const receipt = deferred();
  const page = data();
  page.messages.push(
    { id: "own", mine: true, read: false, status: "released" },
    { id: "pending", mine: false, read: false, status: "pending" },
    { id: "seen", mine: false, read: true, status: "released" },
  );
  const f = fixture(
    vi.fn().mockResolvedValueOnce(page).mockReturnValueOnce(receipt.promise),
  );
  f.ready();
  await vi.waitFor(() => expect(f.store.getSnapshot().data).not.toBeNull());
  const read = f.store.acknowledge([
    "one",
    "one",
    "own",
    "pending",
    "seen",
    "off-page",
  ]);
  await f.store.acknowledge(["one"]);
  expect(f.request).toHaveBeenLastCalledWith(
    "/v1/conversations/thread/read",
    "POST",
    { message_ids: ["one"] },
  );
  expect(f.request).toHaveBeenCalledTimes(2);
  receipt.resolve({ acknowledged: 1 });
  await read;
  expect(f.store.getSnapshot().data.messages[0].read).toBe(true);
});
it.each([401, 403, 404, 412])(
  "denial %s clears the page and stops the connection without background retries",
  async (status) => {
    vi.useFakeTimers();
    const f = fixture(vi.fn().mockRejectedValue({ status }));
    f.ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.store.getSnapshot()).toMatchObject({
      data: null,
      connection: "denied",
    });
    expect(f.disposed).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60000);
    expect(f.request).toHaveBeenCalledTimes(1);
  },
);
it("keeps the exact-message or older-page path when updates arrive", async () => {
  const path = "/v1/conversations/thread/messages?message=exact";
  const f = fixture(vi.fn().mockResolvedValue(data()), path);
  f.ready();
  await vi.waitFor(() => expect(f.store.getSnapshot().data).not.toBeNull());
  f.live.invalidate();
  await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(2));
  expect(f.request.mock.calls.every((call) => call[0] === path)).toBe(true);
});
it("a transient history failure hides stale content and retries while transport remains authorized", async () => {
  vi.useFakeTimers();
  const f = fixture(
    vi
      .fn()
      .mockResolvedValueOnce(data())
      .mockRejectedValueOnce(Error("Offline"))
      .mockResolvedValueOnce(data("recovered")),
  );
  f.ready();
  await vi.advanceTimersByTimeAsync(0);
  f.live.invalidate();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.store.getSnapshot()).toMatchObject({
    data: null,
    connection: "reconnecting",
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.store.getSnapshot().data.messages[0].id).toBe("recovered");
});
it("live recovery cancels superseded outage retries instead of issuing duplicate history requests", async () => {
  vi.useFakeTimers();
  const f = fixture(
    vi
      .fn()
      .mockRejectedValueOnce(Error("Offline"))
      .mockRejectedValueOnce(Error("Still offline"))
      .mockResolvedValue(data("recovered")),
  );
  f.ready();
  await vi.advanceTimersByTimeAsync(1000);
  f.live.invalidate();
  await vi.advanceTimersByTimeAsync(1000);
  f.live.invalidate();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.store.getSnapshot().data.messages[0].id).toBe("recovered");
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.request).toHaveBeenCalledTimes(3);
});
