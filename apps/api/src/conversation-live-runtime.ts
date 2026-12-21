import { requestAddress, isVercel } from "./runtime-config.ts";
import type { Express } from "express";
import type { Server, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type pg from "pg";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { user } from "./auth.ts";
import { ensure, sessionPool } from "./db.ts";
import { conversationOrigin } from "./origins.ts";
import { createConversationLiveStore } from "./conversation-live-store.ts";
import { createConversationChannel } from "./conversation-live-channel.ts";

const channelName = "pitchside_conversation_live";
const hintShape = z.union([
  z.object({ thread: z.uuid(), recipient: z.uuid().nullable() }).strict(),
  z.object({ access: z.uuid() }).strict(),
]);
type Store = ReturnType<typeof createConversationLiveStore>;
export function conversationLiveRoutes(app: Express, store: Store) {
  app.post("/api/v1/conversations/:id/live-ticket", async (req, res) => {
    const actor = user(req);
    z.object({}).strict().parse(req.body);
    const origin = conversationOrigin(req.headers.origin);
    ensure(origin, 403, "Origin not allowed.");
    ensure(
      req.authSessionId && req.authExpiresAt,
      401,
      "Please sign in again.",
    );
    res.json(
      await store.issue(
        {
          user_id: actor.id,
          session_id: req.authSessionId,
          conversation_id: z.uuid().parse(req.params.id),
          mfa_verified: !!actor.mfa_verified,
          credential_expires: req.authExpiresAt,
        },
        origin,
      ),
    );
  });
}

export function createConversationLiveRuntime(
  http: Server,
  store: Store,
  database: pg.Pool = sessionPool,
) {
  const sockets = new Map<
    WebSocket,
    {
      channel: ReturnType<typeof createConversationChannel>;
      binding: { user_id: string; conversation_id: string } | null;
    }
  >();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 256,
    perMessageDeflate: false,
  });
  let stopped = false,
    healthy = false,
    connecting = false,
    pending = 0;
  let listener: pg.PoolClient | undefined;
  let releaseListener: (() => void) | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let maintenance: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const closeAll = () => {
    for (const item of sockets.values()) item.channel.stop(1013);
  };
  function scheduleReconnect() {
    if (stopped || reconnect || isVercel) return;
    reconnect = setTimeout(
      () => {
        reconnect = undefined;
        void connect();
      },
      Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)),
    );
    reconnect.unref();
  }
  async function connect() {
    if (stopped || connecting || listener) return;
    connecting = true;
    let release: (() => void) | undefined;
    try {
      const db = await database.connect();
      let released = false;
      const lost = () => {
        if (released) return;
        released = true;
        db.removeListener("notification", notify);
        db.removeListener("error", lost);
        db.removeListener("end", lost);
        if (listener === db) {
          listener = undefined;
          releaseListener = undefined;
        }
        healthy = false;
        db.release(true);
        if (!isVercel || [...sockets.values()].some((item) => item.binding)) closeAll();
        scheduleReconnect();
      };
      const notify = (event: pg.Notification) => {
        if (
          !healthy ||
          event.channel !== channelName ||
          !event.payload ||
          event.payload.length > 256
        )
          return;
        let parsed: ReturnType<typeof hintShape.safeParse>;
        try {
          parsed = hintShape.safeParse(JSON.parse(event.payload));
        } catch {
          return;
        }
        if (!parsed.success) return;
        const hint = parsed.data;
        for (const item of sockets.values()) {
          const binding = item.binding;
          if (!binding) continue;
          if (
            "access" in hint
              ? hint.access === binding.user_id
              : hint.thread === binding.conversation_id &&
                (!hint.recipient || hint.recipient === binding.user_id)
          )
            item.channel.invalidate();
        }
      };
      release = lost;
      if (stopped) {
        lost();
        return;
      }
      listener = db;
      releaseListener = lost;
      db.on("notification", notify);
      db.on("error", lost);
      db.on("end", lost);
      await db.query(`listen ${channelName}`);
      if (!released && !stopped) {
        healthy = true;
        failures = 0;
      }
    } catch {
      if (release) release();
      else {
        healthy = false;
        closeAll();
        scheduleReconnect();
      }
    } finally {
      connecting = false;
    }
  }
  // Share one listener between authenticated sockets. Idle functions hold none.
  let opening: Promise<void> | undefined;
  function releaseIdle() {
    if (isVercel && ![...sockets.values()].some((item) => item.binding))
      releaseListener?.();
  }
  function reject(socket: Duplex, status: number) {
    if (socket.destroyed) return;
    socket.end(
      `HTTP/1.1 ${status} Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  }
  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => {});
    const origin = conversationOrigin(request.headers.origin);
    if (request.url !== "/api/live/conversation" || request.method !== "GET") {
      reject(socket, 404);
      return;
    }
    if (
      !origin ||
      request.headers["sec-websocket-protocol"] ||
      head.length > 256
    ) {
      reject(socket, 403);
      return;
    }
    if (stopped || (!isVercel && !healthy) || sockets.size + pending >= 256) {
      reject(socket, 503);
      return;
    }
    pending++;
    let reservation: string | undefined;
    const timeout = setTimeout(() => socket.destroy(), 5000);
    void (async () => {
      try {
        reservation = await store.reserve(
          requestAddress(request),
          origin,
        );
        if (stopped || (!isVercel && !healthy) || socket.destroyed) {
          await store.release(reservation);
          return;
        }
        const lease = reservation;
        wss.handleUpgrade(request, socket, head, (ws) => {
          const item = { binding: null, channel: undefined } as unknown as {
            binding: { user_id: string; conversation_id: string } | null;
            channel: ReturnType<typeof createConversationChannel>;
          };
          item.channel = createConversationChannel({
            socket: {
              get bufferedAmount() {
                return ws.bufferedAmount;
              },
              send: (frame) => {
                if (ws.readyState !== WebSocket.OPEN)
                  throw Error("Closed transport");
                ws.send(frame);
              },
              close: (code) => {
                ws.close(code);
                const terminate = setTimeout(() => ws.terminate(), 1000);
                terminate.unref();
                ws.once("close", () => clearTimeout(terminate));
              },
            },
            access: {
              redeem: async (ticket) => {
                item.binding = await store.redeem(lease, ticket);
                if (!item.binding || stopped || !sockets.has(ws)) return false;
                if (isVercel && !healthy) {
                  opening ??= connect().finally(() => { opening = undefined; });
                  await opening;
                  releaseIdle();
                }
                return healthy;
              },
              withAccess: (enqueue) =>
                store.withAccess(lease, () => {
                  if (!healthy || stopped) throw Error("Listener unavailable");
                  enqueue();
                }),
              release: () => store.release(lease),
            },
          });
          sockets.set(ws, item);
          ws.on("message", (data, binary) => {
            if (binary) item.channel.stop(1008);
            else item.channel.receive(data.toString());
          });
          ws.on("error", () => item.channel.stop(1013));
          ws.on("close", () => {
            sockets.delete(ws);
            releaseIdle();
            item.channel.stop();
          });
        });
      } catch {
        if (reservation) await store.release(reservation).catch(() => {});
        reject(socket, 503);
      } finally {
        pending--;
        clearTimeout(timeout);
      }
    })();
  };
  function maintain() {
    if (stopped) return;
    maintenance = setTimeout(() => {
      maintenance = undefined;
      void store
        .prune()
        .catch(() => {})
        .finally(maintain);
    }, 60000);
    maintenance.unref();
  }
  return {
    async start() {
      http.on("upgrade", upgrade);
      if (!isVercel) {
        await connect();
        maintain();
      }
    },
    status: () => ({
      ready: !stopped && (healthy || (isVercel && sockets.size === 0)),
      ...(isVercel ? { listening: healthy } : {}),
      connections: sockets.size,
      pending,
    }),
    async stop() {
      stopped = true;
      healthy = false;
      http.removeListener("upgrade", upgrade);
      if (reconnect) clearTimeout(reconnect);
      if (maintenance) clearTimeout(maintenance);
      releaseListener?.();
      const active = [...sockets.values()];
      for (const item of active) item.channel.stop(1001);
      await Promise.all(active.map((item) => item.channel.settled()));
      for (const ws of sockets.keys()) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
