import { useEffect, useState, useMemo, useSyncExternalStore } from "react";
import { createConversationHistory } from "./conversation-history.ts";
import type { ConversationSocket } from "./conversation-live.ts";

/** One bounded page, exact-message entry, and idempotent visible-message receipts. */
export function useConversation(
  request: (path: string, method?: string, body?: any) => Promise<any>,
  thread: string | null,
  enabled = true,
  message: string | null = null,
  refreshRevision = 0,
  live: { scope: string; socket: () => ConversationSocket },
) {
  const key = `${live.scope}:${thread || ""}:${message || ""}`;
  const [history, setHistory] = useState<{
    key: string;
    cursors: string[];
    latest: boolean;
  }>({ key, cursors: [], latest: false });
  const currentHistory =
    history.key === key ? history : { key, cursors: [], latest: false };
  const cursors = currentHistory.cursors;
  const before = cursors.at(-1);
  const target = !currentHistory.latest ? message : null;
  const path = thread
    ? `/v1/conversations/${thread}/messages${before ? `?before=${encodeURIComponent(before)}` : target ? `?message=${encodeURIComponent(target)}` : ""}`
    : null;
  const controller = useMemo(
    () =>
      createConversationHistory({
        request,
        thread: thread || "",
        path: path || "",
        socket: live.socket,
      }),
    [request, thread, path, live.scope, live.socket, enabled],
  );
  const result = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  useEffect(() => {
    if (!path || !enabled) return;
    return controller.start();
  }, [controller, path, enabled]);
  useEffect(() => {
    controller.reload();
  }, [controller, refreshRevision]);
  const current = enabled && path ? result : null;
  const reload = controller.reload;
  return {
    data: current?.data ?? null,
    error: current?.error ?? "",
    reload,
    acknowledge: controller.acknowledge,
    connection: current?.connection || "idle",
    viewingOlder: cursors.length > 0 || !!target,
    older: () => {
      if (current?.data.next_cursor)
        setHistory({
          ...currentHistory,
          cursors: [...cursors, current.data.next_cursor],
        });
    },
    newer: () =>
      setHistory({
        ...currentHistory,
        cursors: cursors.slice(0, -1),
        latest: cursors.length === 0 ? true : currentHistory.latest,
      }),
    latest: () => {
      setHistory({ key, cursors: [], latest: true });
      reload();
    },
  };
}

/** At least half a bubble (or half the viewport for very tall bubbles). */
export function messageIsVisible(
  top: number,
  height: number,
  viewportTop: number,
  viewportHeight: number,
) {
  if (height <= 0 || viewportHeight <= 0) return false;
  const overlap = Math.max(
    0,
    Math.min(top + height, viewportTop + viewportHeight) -
      Math.max(top, viewportTop),
  );
  return overlap >= Math.min(height, viewportHeight) * 0.5;
}
