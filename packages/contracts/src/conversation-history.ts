import {
  connectConversation,
  type ConversationSocket,
  type ConversationLiveState,
} from "./conversation-live.ts";

type Request = (path: string, method?: string, body?: any) => Promise<any>;
export type ConversationHistoryState = {
  data: any;
  error: string;
  connection: ConversationLiveState | "idle";
};
/** One visible, session-bound page. Old instances never publish into new scopes. */
export function createConversationHistory(options: {
  request: Request;
  thread: string;
  path: string;
  socket: () => ConversationSocket;
  connect?: typeof connectConversation;
}) {
  let snapshot: ConversationHistoryState = {
    data: null,
    error: "",
    connection: "idle",
  };
  const subscribers = new Set<() => void>();
  let active = false,
    connected = false,
    lifecycle = 0,
    epoch = 0,
    running = false,
    dirty = false;
  let pending = new Set<string>();
  let disconnect: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let consistency: ReturnType<typeof setInterval> | undefined;
  const publish = (value: ConversationHistoryState) => {
    snapshot = value;
    subscribers.forEach((fn) => fn());
  };
  const clear = (
    connection: ConversationHistoryState["connection"],
    error = "",
  ) => {
    ++epoch;
    connected = false;
    running = false;
    dirty = false;
    pending = new Set();
    if (retry) clearTimeout(retry);
    retry = undefined;
    publish({ data: null, error, connection });
  };
  const isDenied = (error: any) => [401, 403, 404, 412].includes(error?.status);
  async function load() {
    if (!active || !connected) return;
    if (running) {
      dirty = true;
      return;
    }
    // A live hint or manual refresh supersedes a scheduled recovery attempt.
    // Keep only one retry, including when several hints arrive during an outage.
    if (retry) clearTimeout(retry);
    retry = undefined;
    running = true;
    dirty = false;
    const version = epoch;
    try {
      const data = await options.request(options.path);
      if (active && connected && version === epoch)
        publish({ data, error: "", connection: "connected" });
    } catch (error: any) {
      if (!active || version !== epoch) return;
      if (isDenied(error)) {
        disconnect?.();
        clear(
          "denied",
          "Conversation access changed. Reopen it after signing in again.",
        );
      } else {
        publish({
          data: null,
          error: error?.message || "Could not load messages.",
          connection: "reconnecting",
        });
        retry = setTimeout(() => {
          retry = undefined;
          void load();
        }, 5000);
      }
    } finally {
      if (active && version === epoch) {
        running = false;
        if (dirty) {
          dirty = false;
          void load();
        }
      }
    }
  }
  const stop = () => {
    active = false;
    ++lifecycle;
    disconnect?.();
    disconnect = undefined;
    if (consistency) clearInterval(consistency);
    consistency = undefined;
    clear("idle");
  };
  return {
    subscribe: (fn: () => void) => {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    },
    getSnapshot: () => snapshot,
    start: () => {
      if (active) return stop;
      active = true;
      const cycle = ++lifecycle;
      disconnect = (options.connect || connectConversation)({
        ticket: () =>
          options.request(
            `/v1/conversations/${options.thread}/live-ticket`,
            "POST",
            {},
          ),
        socket: options.socket,
        state: (state) => {
          if (!active || lifecycle !== cycle) return;
          if (state === "connected") {
            connected = true;
            publish({ ...snapshot, connection: state, error: "" });
          } else
            clear(
              state,
              state === "denied"
                ? "Conversation access changed. Reopen it after signing in again."
                : "",
            );
        },
        invalidate: () => {
          if (active && lifecycle === cycle) void load();
        },
      });
      // Verify canonical state/session even if no notification arrives. This
      // is a recovery check; normal updates arrive through the live channel.
      consistency = setInterval(() => void load(), 30000);
      return stop;
    },
    reload: () => {
      void load();
    },
    acknowledge: async (ids: string[]) => {
      if (!active || !connected || !snapshot.data) return;
      const version = epoch,
        ownPending = pending;
      const eligible = new Set(
        snapshot.data.messages
          .filter((m: any) => !m.mine && !m.read && m.status === "released")
          .map((m: any) => m.id),
      );
      const batch = [...new Set(ids)]
        .filter((id) => eligible.has(id) && !ownPending.has(id))
        .slice(0, 50);
      if (!batch.length) return;
      batch.forEach((id) => ownPending.add(id));
      try {
        await options.request(
          `/v1/conversations/${options.thread}/read`,
          "POST",
          { message_ids: batch },
        );
        if (active && connected && version === epoch && snapshot.data)
          publish({
            ...snapshot,
            data: {
              ...snapshot.data,
              messages: snapshot.data.messages.map((m: any) =>
                batch.includes(m.id) ? { ...m, read: true } : m,
              ),
            },
          });
      } catch (error) {
        if (active && version === epoch && isDenied(error)) {
          disconnect?.();
          clear(
            "denied",
            "Conversation access changed. Reopen it after signing in again.",
          );
        }
      } finally {
        batch.forEach((id) => ownPending.delete(id));
      }
    },
    stop,
  };
}
