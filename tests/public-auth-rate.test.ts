import { expect, it, vi } from "vitest";
import { persistentRateLimiter } from "../apps/api/src/rate-limit.ts";

it("shares an IP budget across register, resend and password recovery", async () => {
  vi.stubEnv("VERCEL", "1");
  try {
    const query = vi.fn(async (_sql: string, args: unknown[]) => ({
      rows: [{ allowed: args[2] !== 600, retry_after: 33 }],
    }));
    const limit = persistentRateLimiter({ query } as any, "a".repeat(64));
    const keys = new Set();
    for (const action of ["register", "resend-verification", "password-reset"]) {
      const res = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();
      await limit({path: "/api/auth/" + action, headers: {}, socket: { remoteAddress: "127.0.0.1" }, method: "POST"} as any, res as any, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(429);
      const params = query.mock.calls.at(-1)![1];
      expect(params.slice(1)).toEqual([10, 600]);
      keys.add(params[0]);
    }
    expect(keys.size).toBe(1);
  } finally {
    vi.unstubAllEnvs();
  }
});
