export interface ServerConversationSocket {
  send(frame: string): void;
  close(code: number): void;
  readonly bufferedAmount: number;
}
export interface ConversationChannelAccess {
  /** Redeem a short-lived, one-use capability into the already reserved connection lease. */
  redeem(ticket: string): Promise<boolean>;
  /** Recheck/renew current authority and invoke enqueue while its database locks remain held. */
  withAccess(enqueue: () => void): Promise<boolean>;
  release(): Promise<void>;
}
export interface ConversationChannelOptions {
  socket: ServerConversationSocket;
  access: ConversationChannelAccess;
  now?: () => number;
  schedule?: (callback: () => void, milliseconds: number) => unknown;
  cancel?: (handle: unknown) => void;
}

/** Bounded per-connection protocol; storage admission and listener ownership live outside this class. */
export function createConversationChannel(options: ConversationChannelOptions) {
  const now = options.now ?? (() => performance.now());
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel =
    options.cancel ??
    ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let closed = false;
  let subscribed = false;
  let ready = false;
  let authorizing = false;
  let dirty = false;
  let heartbeatDue = false;
  let lastPong = now();
  let windowStart = now();
  let frames = 0;
  let handshake: unknown;
  let heartbeat: unknown;
  let flushTimer: unknown;
  let releaseFlight: Promise<void> | undefined;

  function stop(code = 1000) {
    if (closed) return;
    closed = true;
    for (const timer of [handshake, heartbeat, flushTimer])
      if (timer !== undefined) cancel(timer);
    handshake = heartbeat = flushTimer = undefined;
    dirty = heartbeatDue = false;
    try {
      options.socket.close(code);
    } catch {
      /* Transport already closed. */
    }
    releaseFlight = Promise.resolve()
      .then(() => options.access.release())
      .catch(() => {
        // A failed cleanup cannot renew the independently expiring database lease.
      });
  }
  function enqueue(type: "ready" | "invalidate" | "heartbeat") {
    if (closed) return;
    if (options.socket.bufferedAmount > 32768) {
      stop(1013);
      return;
    }
    try {
      options.socket.send(JSON.stringify({ type }));
    } catch {
      stop(1013);
    }
  }
  function scheduleFlush() {
    if (closed || !ready || authorizing || flushTimer !== undefined) return;
    flushTimer = schedule(() => {
      flushTimer = undefined;
      void flush();
    }, 25);
  }
  async function flush() {
    if (closed || !ready || authorizing || (!dirty && !heartbeatDue)) return;
    if (now() - lastPong >= 45000) {
      stop(1013);
      return;
    }
    authorizing = true;
    // New hints arriving during authorization remain dirty for a later bounded flush.
    const invalidate = dirty;
    const beat = heartbeatDue;
    dirty = heartbeatDue = false;
    try {
      const allowed = await options.access.withAccess(() => {
        if (closed) return;
        if (invalidate) enqueue("invalidate");
        if (beat) enqueue("heartbeat");
      });
      if (!allowed) stop(4403);
    } catch {
      stop(1013);
    } finally {
      authorizing = false;
      if (!closed && (dirty || heartbeatDue)) scheduleFlush();
    }
  }
  function nextHeartbeat() {
    if (closed) return;
    heartbeat = schedule(() => {
      heartbeat = undefined;
      heartbeatDue = true;
      scheduleFlush();
      nextHeartbeat();
    }, 15000);
  }
  async function subscribe(ticket: string) {
    authorizing = true;
    try {
      const accepted = await options.access.redeem(ticket);
      if (closed) {
        // Redemption may have committed after transport cleanup. Release again
        // after that result so it cannot retain a newly associated account slot.
        await options.access.release();
        return;
      }
      if (!accepted) {
        stop(4403);
        return;
      }
      const allowed = await options.access.withAccess(() => {
        if (closed) return;
        enqueue("ready");
        if (!closed) ready = true;
      });
      if (closed) return;
      if (!allowed) {
        stop(4403);
        return;
      }
      if (!ready) {
        stop(1013);
        return;
      }
      if (handshake !== undefined) cancel(handshake);
      handshake = undefined;
      lastPong = now();
      nextHeartbeat();
    } catch {
      stop(1013);
    } finally {
      authorizing = false;
      if (!closed && dirty) scheduleFlush();
    }
  }
  handshake = schedule(() => stop(1008), 10000);
  return {
    receive(data: unknown) {
      if (closed) return;
      if (now() - windowStart >= 60000) {
        windowStart = now();
        frames = 0;
      }
      if (++frames > 16 || typeof data !== "string" || data.length > 256) {
        stop(1008);
        return;
      }
      let frame: { type?: unknown; ticket?: unknown };
      try {
        frame = JSON.parse(data);
      } catch {
        stop(1008);
        return;
      }
      if (!frame || Array.isArray(frame)) {
        stop(1008);
        return;
      }
      if (!subscribed) {
        if (
          Object.keys(frame).length !== 2 ||
          frame.type !== "subscribe" ||
          typeof frame.ticket !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(frame.ticket)
        ) {
          stop(1008);
          return;
        }
        subscribed = true;
        void subscribe(frame.ticket);
      } else if (
        ready &&
        Object.keys(frame).length === 1 &&
        frame.type === "pong"
      ) {
        if (now() - lastPong >= 45000) {
          stop(1013);
          return;
        }
        lastPong = now();
      } else {
        stop(1008);
      }
    },
    invalidate() {
      if (closed) return;
      dirty = true;
      scheduleFlush();
    },
    stop,
    async settled() {
      await releaseFlight;
    },
  };
}
