import { afterAll, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import pg from "pg";
import { pool, type DB } from "../apps/api/src/db.ts";
import { assertProjectDatabase } from "../apps/api/src/db-identity.ts";
import {
  consumeRateLimit,
  persistentRateLimiter,
  pruneRateLimits,
  rateLimitKey,
} from "../apps/api/src/rate-limit.ts";

const keys: string[] = [];
function key() {
  const value = rateLimitKey(
    randomBytes(32).toString("hex"),
    "test",
    randomUUID(),
  );
  keys.push(value);
  return value;
}
afterAll(async () => {
  await pool.query(
    "delete from private.rate_limit_buckets where key_hash=any($1::text[])",
    [keys],
  );
  await pool.end();
});

describe("Persistent request budgets", () => {
  it("admits exactly the shared budget under concurrent independent database connections", async () => {
    const k = key();
    const peer = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: 6,
      onConnect: assertProjectDatabase,
    });
    try {
      const results = await Promise.all(
        Array.from({ length: 45 }, (_, i) =>
          consumeRateLimit(i % 2 ? peer : pool, k, 12),
        ),
      );
      expect(results.filter((x) => x.allowed)).toHaveLength(12);
      expect(results.filter((x) => !x.allowed)).toHaveLength(33);
      expect(
        results.every((x) => x.retry_after >= 1 && x.retry_after <= 60),
      ).toBe(true);
      expect(
        (
          await pool.query(
            "select hits from private.rate_limit_buckets where key_hash=$1",
            [k],
          )
        ).rows[0].hits,
      ).toBe(13);
    } finally {
      await peer.end();
    }
    // A brand-new connection pool has no in-memory history of the requests.
    const restarted = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      onConnect: assertProjectDatabase,
    });
    try {
      expect((await consumeRateLimit(restarted, k, 12)).allowed).toBe(false);
    } finally {
      await restarted.end();
    }
  });

  it("renews an expired budget once under contention and keeps categories independent", async () => {
    const k = key(),
      other = key();
    await consumeRateLimit(pool, k, 4);
    await pool.query(
      "update private.rate_limit_buckets set hits=5,expires_at=now()-interval '1 second' where key_hash=$1",
      [k],
    );
    const renewed = await Promise.all(
      Array.from({ length: 10 }, () => consumeRateLimit(pool, k, 4)),
    );
    expect(renewed.filter((x) => x.allowed)).toHaveLength(4);
    expect((await consumeRateLimit(pool, other, 4)).remaining).toBe(3);
  });

  it("stores only keyed hashes, normalises mapped IPv4 and denies public table access", async () => {
    const secret = randomBytes(32).toString("hex");
    expect(rateLimitKey(secret, "ip:auth:v1", "::ffff:127.0.0.1")).toBe(
      rateLimitKey(secret, "ip:auth:v1", "127.0.0.1"),
    );
    expect(rateLimitKey(secret, "ip:mfa:v1", "127.0.0.1")).not.toBe(
      rateLimitKey(secret, "ip:auth:v1", "127.0.0.1"),
    );
    expect(() => rateLimitKey("short", "scope", "subject")).toThrow("stable");
    const access = await pool.query(
      "select has_table_privilege('anon','private.rate_limit_buckets','SELECT') as anon,has_table_privilege('authenticated','private.rate_limit_buckets','SELECT') as authenticated",
    );
    expect(access.rows[0]).toEqual({ anon: false, authenticated: false });
    const k = rateLimitKey(secret, "test", "private-user@example.test");
    keys.push(k);
    await consumeRateLimit(pool, k, 2);
    const record = (
      await pool.query(
        "select * from private.rate_limit_buckets where key_hash=$1",
        [k],
      )
    ).rows[0];
    expect(Object.keys(record).sort()).toEqual([
      "expires_at",
      "hits",
      "key_hash",
    ]);
    expect(JSON.stringify(record)).not.toContain("private-user");
  });

  it("shares an authenticated invitation budget across create, resend and route casing", async () => {
    const secret = randomBytes(32).toString("hex"),
      uid = randomUUID();
    keys.push(rateLimitKey(secret, "user:invitation:v1", uid));
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: uid } as any;
      next();
    });
    app.use(persistentRateLimiter(pool, secret, "invitation"));
    app.use((_req, res) => res.json({ ok: true }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (let n = 0; n < 20; n++)
        expect(
          (
            await fetch(
              url +
                (n % 2
                  ? "/api/v1/organisations/test/invitations/test/resend"
                  : "/API/V1/ORGANISATIONS/test/INVITE/"),
              { method: "POST" },
            )
          ).status,
        ).toBe(200);
      const denied = await fetch(url + "/api/v1/organisations/another/invite", {
        method: "POST",
      });
      expect(denied.status).toBe(429);
      expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(
        (
          await fetch(
            url + "/api/v1/organisations/test/invitations/test/revoke",
            { method: "POST" },
          )
        ).status,
      ).toBe(200);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    }
  });

  it("limits document writes by account while preserving document reads", async () => {
    const secret = randomBytes(32).toString("hex"),
      uid = randomUUID();
    keys.push(rateLimitKey(secret, "user:document:v1", uid));
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: uid } as any;
      next();
    });
    app.use(persistentRateLimiter(pool, secret, "document"));
    app.use((_req, res) => res.json({ ok: true }));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          fetch(
            url + (i % 2 ? "/api/v1/credentials" : "/API/V1/CREDENTIALS/"),
            { method: "POST" },
          ),
        ),
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(5);
      expect(results.filter((r) => r.status === 429)).toHaveLength(3);
      expect((await fetch(url + "/api/v1/credentials")).status).toBe(200);
      expect(
        (await fetch(url + "/api/v1/credentials/test/document")).status,
      ).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("prunes old buckets without resetting active or recently expired budgets", async () => {
    const [old, recent, active] = [key(), key(), key()];
    for (const k of [old, recent, active]) await consumeRateLimit(pool, k, 2);
    await pool.query(
      "update private.rate_limit_buckets set expires_at=now()-interval '25 hours' where key_hash=$1",
      [old],
    );
    await pool.query(
      "update private.rate_limit_buckets set expires_at=now()-interval '1 hour' where key_hash=$1",
      [recent],
    );
    await pruneRateLimits(pool);
    const rows = (
      await pool.query(
        "select key_hash from private.rate_limit_buckets where key_hash=any($1::text[])",
        [[old, recent, active]],
      )
    ).rows;
    expect(rows.map((x) => x.key_hash).sort()).toEqual([recent, active].sort());
  });

  it("returns Retry-After and cannot be bypassed by forwarding headers or replacing the HTTP server", async () => {
    const secret = randomBytes(32).toString("hex");
    keys.push(
      rateLimitKey(secret, "ip:auth:v1", "127.0.0.1"),
      rateLimitKey(secret, "ip:api:v1", "127.0.0.1"),
    );
    const start = async () => {
      const app = express();
      app.set("trust proxy", false);
      app.use(persistentRateLimiter(pool, secret));
      app.get("/api/auth/login", (_req, res) => res.json({ allowed: true }));
      app.get("/api/health", (_req, res) => res.json({ ok: true }));
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      return {
        server,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      };
    };
    let running = await start();
    const stop = () =>
      new Promise<void>((resolve, reject) =>
        running.server.close((e) => (e ? reject(e) : resolve())),
      );
    try {
      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          fetch(running.url + "/api/auth/login"),
        ),
      );
      expect(results.every((x) => x.status === 200)).toBe(true);
      const denied = await fetch(running.url + "/api/auth/login", {
        headers: {
          "X-Forwarded-For": "198.51.100.1",
          Forwarded: "for=203.0.113.2",
        },
      });
      expect(denied.status).toBe(429);
      expect((await fetch(running.url + "/API/AUTH/LOGIN/")).status).toBe(429);
      const retry = Number(denied.headers.get("retry-after"));
      expect(retry).toBeGreaterThan(0);
      expect(retry).toBeLessThanOrEqual(60);
      expect(((await denied.json()) as any).retry_after).toBe(retry);
      expect((await fetch(running.url + "/api/health")).status).toBe(200);
      await stop();
      running = await start();
      expect((await fetch(running.url + "/api/auth/login")).status).toBe(429);
    } finally {
      await stop();
    }
  });

  it("shares the message-write budget by authenticated user and blocks work on storage failure", async () => {
    const secret = randomBytes(32).toString("hex"),
      userId = randomUUID();
    keys.push(rateLimitKey(secret, "user:message:v1", userId));
    let wrote = 0;
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: userId } as any;
      next();
    });
    app.use(persistentRateLimiter(pool, secret, "message"));
    app.post("/api/v1/conversations/:id/messages", (_req, res) => {
      wrote++;
      res.json({ ok: true });
    });
    app.post("/api/v1/support", (_req, res) => {
      wrote++;
      res.json({ ok: true });
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/conversations/${randomUUID()}/messages`;
      const results = await Promise.all(
        Array.from({ length: 35 }, () => fetch(url, { method: "POST" })),
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(30);
      expect(wrote).toBe(30);
      const support = await fetch(new URL("/api/v1/support", url), {
        method: "POST",
      });
      expect(support.status).toBe(429);
      expect(
        (await fetch(new URL("/API/V1/SUPPORT/", url), { method: "POST" }))
          .status,
      ).toBe(429);
      expect(wrote).toBe(30);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const broken = {
      query: async () => {
        throw Object.assign(new Error("private connection detail"), {
          code: "TEST_UNAVAILABLE",
        });
      },
    } as unknown as DB;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const next = vi.fn(),
      response: any = {
        setHeader: vi.fn(),
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
      };
    try {
      await persistentRateLimiter(broken, secret)(
        { path: "/api/auth/login", ip: "127.0.0.1", socket: {} } as any,
        response,
        next,
      );
      expect(next).not.toHaveBeenCalled();
      expect(response.status).toHaveBeenCalledWith(503);
      expect(JSON.stringify(log.mock.calls)).not.toContain(
        "private connection detail",
      );
    } finally {
      log.mockRestore();
    }
  });
});
