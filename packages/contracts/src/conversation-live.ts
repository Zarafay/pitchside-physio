/** Private content stays in the authorized history API; this channel only invalidates it. */
export type ConversationLiveState =
  "connecting" | "connected" | "reconnecting" | "denied";

export interface ConversationSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface ConversationLiveOptions {
  ticket(): Promise<{ ticket: string }>;
  socket(): ConversationSocket;
  state(value: ConversationLiveState): void;
  invalidate(): void;
  random?: () => number;
  schedule?: (callback: () => void, milliseconds: number) => unknown;
  cancel?: (handle: unknown) => void;
}

/** One instance per visible conversation/session. dispose invalidates every outstanding callback. */
export function connectConversation(options: ConversationLiveOptions) {
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel =
    options.cancel ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const random = options.random ?? Math.random;
  let disposed = false;
  let epoch = 0;
  let failures = 0;
  let connectedOnce = false;
  let connection: ConversationSocket | null = null;
  let retry: unknown;
  let watchdog: unknown;

  const clearWatchdog = () => {
    if (watchdog !== undefined) cancel(watchdog);
    watchdog = undefined;
  };
  const detach = () => {
    clearWatchdog();
    if (!connection) return;
    const socket = connection;
    connection = null;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    try {
      socket.close();
    } catch {
      /* Already closed. */
    }
  };
  const current = (token: number) => !disposed && epoch === token;
  const fail = (token: number, denied = false) => {
    if (!current(token)) return;
    ++epoch;
    detach();
    if (denied) {
      options.state("denied");
      return;
    }
    options.state("reconnecting");
    if (disposed) return;
    const delay = Math.min(15000, 500 * 2 ** Math.min(failures++, 5));
    const jitter = Math.max(0, Math.min(1, random()));
    retry = schedule(
      () => {
        retry = undefined;
        void open();
      },
      Math.round(delay * (0.75 + 0.25 * jitter)),
    );
  };
  const watch = (token: number, milliseconds: number) => {
    clearWatchdog();
    watchdog = schedule(() => fail(token), milliseconds);
  };
  async function open() {
    if (disposed) return;
    const token = ++epoch;
    options.state(connectedOnce || failures ? "reconnecting" : "connecting");
    if (!current(token)) return;
    // The existing authenticated request owns its own shorter network timeout.
    watch(token, 25000);
    let ticket: string;
    try {
      const result = await options.ticket();
      if (!current(token)) return;
      if (
        typeof result?.ticket !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(result.ticket)
      )
        throw new Error("Invalid connection capability");
      ticket = result.ticket;
    } catch (error) {
      const status = (error as { status?: number })?.status;
      fail(
        token,
        status === 401 || status === 403 || status === 404 || status === 412,
      );
      return;
    }
    try {
      const socket = options.socket();
      if (!current(token)) {
        socket.close();
        return;
      }
      connection = socket;
      let ready = false;
      watch(token, 10000);
      socket.onopen = () => {
        if (!current(token)) return;
        try {
          // Never put a credential in the URL, subprotocol, diagnostics or application state.
          socket.send(JSON.stringify({ type: "subscribe", ticket }));
          ticket = "";
        } catch {
          fail(token);
        }
      };
      socket.onmessage = ({ data }) => {
        if (!current(token)) return;
        if (typeof data !== "string" || data.length > 128) {
          fail(token);
          return;
        }
        let frame: { type?: unknown };
        try {
          frame = JSON.parse(data);
        } catch {
          fail(token);
          return;
        }
        if (!frame || Array.isArray(frame) || Object.keys(frame).length !== 1) {
          fail(token);
          return;
        }
        if (frame.type === "denied") {
          fail(token, true);
          return;
        }
        if (!ready) {
          if (frame.type !== "ready") {
            fail(token);
            return;
          }
          ready = true;
          connectedOnce = true;
          failures = 0;
          watch(token, 45000);
          options.state("connected");
          if (current(token)) options.invalidate(); // Re-fetch updates missed while disconnected.
          return;
        }
        if (frame.type === "heartbeat") {
          watch(token, 45000);
          try {
            socket.send('{"type":"pong"}');
          } catch {
            fail(token);
          }
        } else if (frame.type === "invalidate") {
          options.invalidate();
        } else {
          fail(token);
        }
      };
      socket.onerror = () => fail(token);
      socket.onclose = ({ code }) =>
        fail(token, code === 4401 || code === 4403);
    } catch {
      fail(token);
    }
  }
  void open();
  return () => {
    if (disposed) return;
    disposed = true;
    ++epoch;
    if (retry !== undefined) cancel(retry);
    retry = undefined;
    detach();
  };
}
