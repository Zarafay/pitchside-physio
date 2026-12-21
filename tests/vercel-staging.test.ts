import { afterEach, expect, it, vi } from "vitest";
import express from "express";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { assets } from "../apps/api/src/map-assets.generated.ts";
import { readFileSync } from "node:fs";
import {
  requestAddress,
  stagingRuntime,
  httpsOrigin,
} from "../apps/api/src/runtime-config.ts";
import { assertProjectDatabase } from "../apps/api/src/db-identity.ts";
import {
  serverlessJobs,
  jobs,
  jobsForMutation,
  type Job,
} from "../apps/api/src/serverless-jobs.ts";
import { parseSmtpSettings } from "../apps/api/src/smtp-configuration.ts";

const ref = "a".repeat(20);
const env = {
  VERCEL: "1",
  APP_ENV: "staging",
  APP_URL: "https://staging.example.org",
  DATABASE_URL:
    "postgresql://pitchside_api." +
    ref +
    ":fake@aws-0-eu-west-1.pooler.supabase.com:5432/postgres",
  SUPABASE_URL: "https://" + ref + ".supabase.co",
  SUPABASE_ANON_KEY: "anon",
  SUPABASE_SERVICE_ROLE_KEY: "server",
  PAYMENT_PROVIDER: "stripe_test",
  RATE_LIMIT_SECRET: "1".repeat(64),
  CRON_SECRET: "2".repeat(64),
  WORKER_SECRET: "3".repeat(64),
};
afterEach(() => vi.unstubAllEnvs());
it("requires a matching restricted session pooler and staging-only credentials", async () => {
  const { identity } = stagingRuntime(env);
  expect(identity).toBe("pitchside-physio-staging-" + ref);
  for (const patch of [
    { APP_ENV: "production" },
    { VERCEL: "0" },
    { PITCHSIDE_DB_CONTEXT: "admin" },
    { LOCAL_SMTP_PORT: "55425" },
    { PAYMENT_PROVIDER: "local_simulator" },
    { STRIPE_SECRET_KEY: "sk_live_example" },
    { CRON_SECRET: env.WORKER_SECRET },
    { RATE_LIMIT_SECRET: "" },
    { SUPABASE_URL: "http://127.0.0.1:55421" },
    { SUPABASE_URL: "https://" + "b".repeat(20) + ".supabase.co" },
    ...["?sslmode=disable", "?host=localhost"].map((query) => ({
      DATABASE_URL: env.DATABASE_URL + query,
    })),
    ...[
      ["5432", "6543"],
      ["pitchside_api", "postgres"],
      [".supabase.com", ".supabase.com.evil.org"],
    ].map(([from, to]) => ({
      DATABASE_URL: env.DATABASE_URL.replace(from, to),
    })),
  ])
    expect(() => stagingRuntime({ ...env, ...patch })).toThrow();
  const client = (project_key: string) =>
    ({
      query: async () => ({
        rows: [{ id: "private.runtime_identity", project_key }],
      }),
    }) as any;
  await expect(
    assertProjectDatabase(client(identity), false, identity),
  ).resolves.toBeUndefined();
  await expect(
    assertProjectDatabase(client("pitchside-physio-local-v1"), false, identity),
  ).rejects.toMatchObject({ code: "WRONG_PROJECT_DATABASE" });
  await expect(assertProjectDatabase(client(identity))).rejects.toMatchObject({
    code: "WRONG_PROJECT_DATABASE",
  });
});
it.each([
  "https://u:p@site.example",
  "https://site.example/path",
  "http://example.com",
  "https://127.0.0.1",
  "https://localhost",
  "https://sub.localhost",
  "https://site.example?test",
])("rejects unsafe origins %s", (value) =>
  expect(() => httpsOrigin(value)).toThrow(),
);
it("ignores forwarded addresses on local requests", () => {
  const request = {
    headers: {
      "x-forwarded-for": "9.8.7.6",
      "x-vercel-forwarded-for": "2001:db8::1",
    },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
  expect(requestAddress(request, false)).toBe("127.0.0.1");
  expect(requestAddress(request, true)).toBe("2001:db8::1");
  request.headers["x-vercel-forwarded-for"] = "1.2.3.4, 5.6.7.8";
  expect(requestAddress(request, true)).toBe("unknown");
});
it("reserves fixed addresses for local SMTP and pins hosted mail to Gmail TLS", () => {
  const config = {
    SMTP_HOST: "smtp.gmail.com",
    SMTP_PORT: "465",
    SMTP_USER: "support@example.test",
    SMTP_APP_PASSWORD: "abcd efgh ijkl mnop",
    SMTP_ALLOWED_RECIPIENTS: "TEST@example.org",
  };
  expect(parseSmtpSettings(config)?.recipients).toEqual(["test@example.org"]);
  expect(parseSmtpSettings(config, true)?.recipients).toEqual([]);
  expect(parseSmtpSettings({ ...config, SMTP_ALLOWED_RECIPIENTS: undefined }, true)?.recipients).toEqual([]);
  expect(() => parseSmtpSettings({ ...config, SMTP_ALLOWED_RECIPIENTS: "*" })).toThrow();
  for (const patch of [
    { SMTP_HOST: "localhost" },
    { SMTP_PORT: "25" },
    { SMTP_APP_PASSWORD: "abc" },
  ])
    expect(() => parseSmtpSettings({ ...config, ...patch }, true)).toThrow();
});
it("delivers only job names for successful writes and keeps cron and internal credentials separate", async () => {
  vi.stubEnv("WORKER_SECRET", env.WORKER_SECRET);
  vi.stubEnv("CRON_SECRET", env.CRON_SECRET);
  const app = express(),
    published: Job[] = [],
    ran: Job[] = [],
    pending: Promise<void>[] = [];
  serverlessJobs(
    app,
    async (name) => {
      ran.push(name);
    },
    async (name) => {
      published.push(name);
    },
    (p) => {
      pending.push(p);
    },
  );
  app.post("/api/auth/register", (_, res) => res.sendStatus(202));
  app.post("/api/no", (_, res) => res.sendStatus(403));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    const call = async (path: string, secret = "", method = "POST") =>
      (
        await fetch("http://127.0.0.1:" + address.port + path, {
          method,
          headers: { Authorization: "Bearer " + secret },
        })
      ).status;
    expect(await call("/api/auth/register")).toBe(202);
    expect(await call("/api/no")).toBe(403);
    await Promise.all(pending);
    expect(published).toEqual(["auth"]);
    expect(jobsForMutation("/api/webhooks/stripe")).toEqual([
      "payments",
      "events",
    ]);
    expect(jobsForMutation("/api/v1/me/email/request")).toContain("auth");
    expect(await call("/internal/work/events", env.CRON_SECRET)).toBe(404);
    expect(await call("/internal/work/anything", env.WORKER_SECRET)).toBe(404);
    expect(await call("/internal/work/events", env.WORKER_SECRET)).toBe(204);
    expect(ran).toEqual(["events"]);
    expect(await call("/api/cron/recover", env.WORKER_SECRET, "GET")).toBe(401);
    expect(await call("/api/cron/recover", env.CRON_SECRET, "GET")).toBe(204);
    expect(published).toEqual(["auth", ...jobs]);
  } finally {
    server.close();
  }
});
it("keeps internal jobs outside the API rewrite and includes map assets", () => {
  const config = JSON.parse(readFileSync("vercel.json", "utf8"));
  expect(config.rewrites[0]).toEqual({
    source: "/api/:path*",
    destination: { service: "api" },
  });
  expect(
    config.services.web.functions["app/internal/work/route.ts"]
      .experimentalTriggers[0].topic,
  ).toBe("pitchside-work");
  expect(config.rewrites).toContainEqual({ source: "/", destination: { service: "web" } });
  expect([...assets.keys()].sort()).toEqual([
    "leaflet.css", "leaflet.js", "picker", "picker.css", "picker.js",
  ]);
  expect(assets.get("picker")).toContain("Use map centre");
});

import { scanViaGateway } from "../apps/api/src/document-scanner.ts";
import { credentialStore } from "../apps/api/src/staging-media.ts";
import { createHash } from "node:crypto";

it("rejects a disabled scanner, stale signatures, mismatched bytes and invalid responses", async () => {
  const bytes = Buffer.from("test only");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const engine =
    "ClamAV 1.4.2/12345/" + new Date().toUTCString().replace(" GMT", "");
  const gateway = {
    SCANNER_ORIGIN: "https://scanner.example.org",
    SCANNER_TOKEN: "t".repeat(40),
  };
  const fake =
    (patch: Record<string, string | undefined> = {}) =>
    async () =>
      Response.json({ status: "clean", sha256: hash, engine, ...patch });
  await expect(scanViaGateway(bytes, gateway, fake())).resolves.toEqual({
    status: "clean",
    engine,
  });
  await expect(
    scanViaGateway(bytes, gateway, fake({ status: "blocked" })),
  ).resolves.toMatchObject({ status: "blocked" });
  await expect(scanViaGateway(bytes, {}, fake())).rejects.toThrow();
  for (const patch of [
    { engine: "ClamAV 1.4.2/12345/2020-01-01" },
    { sha256: "bad" },
    { status: "unknown" },
  ])
    await expect(scanViaGateway(bytes, gateway, fake(patch))).rejects.toThrow();
  await expect(
    scanViaGateway(bytes, gateway, async () => new Response("a".repeat(2049))),
  ).rejects.toThrow();
});
it("derives private Cloudinary settings without requesting an upload", () => {
  const network = vi.fn();
  expect(credentialStore("cloudinary://123:fake@demo", network).cloud).toBe(
    "demo",
  );
  for (const value of [
    "https://123:fake@demo",
    "cloudinary://123@demo",
    "cloudinary://123:fake@demo?upload_prefix=bad",
    "bad",
  ])
    expect(() => credentialStore(value, network)).toThrow(
      "Invalid server media configuration.",
    );
  expect(network).not.toHaveBeenCalled();
  expect(jobsForMutation("/api/v1/me/photo")).toContain("media");
});
