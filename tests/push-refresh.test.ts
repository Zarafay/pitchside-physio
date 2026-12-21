import { afterEach, expect, it, vi } from "vitest";
import { createPushRefresh } from "../apps/mobile/src/push-refresh.ts";
import { SessionController } from "../apps/mobile/src/session-controller.ts";

const data = (n = 1, recipientId = "owner") => ({
  kind: "pitchside.notification.v1",
  recipientId,
  notificationId: `b24c1f33-814c-4d10-9779-${String(n).padStart(12, "0")}`,
  title: "Untrusted text",
  href: "https://untrusted.invalid",
});
function fixture(foreground = true) {
  vi.useFakeTimers();
  let current = true;
  const refresh = vi.fn();
  const observer = createPushRefresh({
    userId: "owner",
    isCurrent: () => current,
    foreground,
    refresh,
  });
  return {
    observer,
    refresh,
    revoke: () => {
      current = false;
    },
  };
}
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

it("coalesces different receipts and duplicate delivery into one data invalidation with no payload", () => {
  const { observer, refresh } = fixture();
  observer.receive(data());
  observer.receive(data());
  observer.receive(data(2));
  expect(refresh).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(refresh.mock.calls).toEqual([[]]);
  observer.receive(data());
  vi.advanceTimersByTime(500);
  expect(refresh).toHaveBeenCalledTimes(1);
  observer.dispose();
});

it("refreshes a later arrival after an earlier burst was consumed", () => {
  const { observer, refresh } = fixture();
  observer.receive(data());
  vi.advanceTimersByTime(500);
  observer.receive(data(2));
  vi.advanceTimersByTime(500);
  expect(refresh).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(4500);
  expect(refresh).toHaveBeenCalledTimes(2);
  observer.dispose();
});

it("ignores foreign-account, malformed and unversioned receipts", () => {
  const { observer, refresh } = fixture();
  for (const value of [
    null,
    [],
    {},
    data(1, "other"),
    { ...data(), kind: "other" },
    { ...data(), notificationId: "https://untrusted.invalid" },
  ])
    observer.receive(value);
  vi.advanceTimersByTime(1000);
  expect(refresh).not.toHaveBeenCalled();
  observer.dispose();
});

it("queues background receipts until resume, including ones received before inactive", () => {
  const { observer, refresh } = fixture();
  observer.receive(data());
  observer.setForeground(false);
  observer.receive(data(2));
  vi.advanceTimersByTime(5000);
  expect(refresh).not.toHaveBeenCalled();
  observer.setForeground(true);
  vi.advanceTimersByTime(500);
  expect(refresh).toHaveBeenCalledTimes(1);
  observer.dispose();
});

it("recovers missed pushes on resume without a receipt or enabled push permission", () => {
  const { observer, refresh } = fixture(false);
  observer.setForeground(true);
  observer.setForeground(true);
  vi.advanceTimersByTime(500);
  expect(refresh).toHaveBeenCalledTimes(1);
  observer.setForeground(false);
  observer.setForeground(true);
  vi.advanceTimersByTime(5000);
  expect(refresh).toHaveBeenCalledTimes(2);
  observer.dispose();
});

it("rejects queued and newly arriving receipts immediately at identity change, before effect cleanup", () => {
  const { observer, refresh, revoke } = fixture();
  observer.receive(data());
  revoke();
  observer.receive(data(2));
  observer.setForeground(false);
  observer.setForeground(true);
  vi.advanceTimersByTime(1000);
  expect(refresh).not.toHaveBeenCalled();
  observer.dispose();
});

it("cancels all scheduled work and late native callbacks on disposal", () => {
  const { observer, refresh } = fixture();
  observer.receive(data());
  observer.dispose();
  observer.receive(data(2));
  observer.setForeground(false);
  observer.setForeground(true);
  vi.advanceTimersByTime(1000);
  expect(refresh).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("allows an old receipt to retry after the dedup window (such as after an offline refresh)", () => {
  const { observer, refresh } = fixture();
  observer.receive(data());
  vi.advanceTimersByTime(60000);
  observer.receive(data());
  vi.advanceTimersByTime(500);
  expect(refresh).toHaveBeenCalledTimes(2);
  observer.dispose();
});

it("bounds retained receipt IDs while still coalescing a large burst", () => {
  const { observer, refresh } = fixture();
  for (let i = 1; i <= 129; i++) observer.receive(data(i));
  vi.advanceTimersByTime(500);
  observer.receive(data(1));
  vi.advanceTimersByTime(5000);
  expect(refresh).toHaveBeenCalledTimes(2);
  observer.dispose();
});

it("session-owned revisions cannot be invalidated by signed-out or stale observers", async () => {
  const session = new SessionController(null);
  const initial = session.getSnapshot().generation;
  session.invalidateData(initial);
  expect(session.getSnapshot().dataRevision).toBe(0);
  await session.persist({ access_token: "A", refresh_token: "A-refresh" });
  const generation = session.getSnapshot().generation;
  session.invalidateData(generation);
  expect(session.getSnapshot().dataRevision).toBe(1);
  const signingOut = session.persist(null);
  expect(session.isCurrentSession(generation)).toBe(false);
  session.invalidateData(generation);
  expect(session.getSnapshot().dataRevision).toBe(0);
  await signingOut;
  await session.persist({ access_token: "B", refresh_token: "B-refresh" });
  session.invalidateData(generation);
  expect(session.getSnapshot().dataRevision).toBe(0);
  session.invalidateData(session.getSnapshot().generation);
  expect(session.getSnapshot().dataRevision).toBe(1);
});

it("token rotation keeps the same refresh scope without resetting data revisions", async () => {
  const session = new SessionController(null);
  await session.persist({ access_token: "A", refresh_token: "A-refresh" });
  const generation = session.getSnapshot().generation;
  session.invalidateData(generation);
  await session.replaceRefreshed(
    { access_token: "rotated", refresh_token: "rotated-refresh" },
    generation,
  );
  expect(session.isCurrentSession(generation)).toBe(true);
  expect(session.getSnapshot().dataRevision).toBe(1);
});

it("pending foreground refresh cannot cross a real session controller account switch", async () => {
  vi.useFakeTimers();
  const session = new SessionController(null);
  await session.persist({ access_token: "A", refresh_token: "A-refresh" });
  const generation = session.getSnapshot().generation;
  const observer = createPushRefresh({
    userId: "owner",
    foreground: true,
    isCurrent: () => session.isCurrentSession(generation),
    refresh: () => session.invalidateData(generation),
  });
  observer.receive(data());
  await session.persist({ access_token: "B", refresh_token: "B-refresh" });
  vi.advanceTimersByTime(1000);
  expect(session.getSnapshot().dataRevision).toBe(0);
  observer.dispose();
});
