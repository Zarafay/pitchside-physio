import { timingSafeEqual } from "node:crypto";
import type { Express } from "express";
import { send } from "@vercel/queue";
import { waitUntil } from "@vercel/functions";

export const jobs = [
  "auth",
  "events",
  "reminders",
  "payments",
  "maintenance",
  "media",
  "guest",
] as const;
export type Job = (typeof jobs)[number];

export function authorized(
  header: string | undefined,
  secret: string | undefined,
) {
  if (!header || !secret || !/^[a-f0-9]{64}$/i.test(secret)) return false;
  const a = Buffer.from(header),
    b = Buffer.from("Bearer " + secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function jobsForMutation(path: string): Job[] {
  if (
    /^\/api\/auth\/(register|resend-verification|password-reset)\/?$/.test(path)
  )
    return ["auth"];
  if (/\/(credentials|files|photo)(\/|$)/.test(path))
    return ["media", "events"];
  if (path.startsWith("/api/v1/guest-support/")) return ["guest", "events"];
  if (path.startsWith("/api/webhooks/")) return ["payments", "events"];
  if (path.startsWith("/api/auth/") || path.includes("email"))
    return ["auth", "events"];
  return ["events"];
}

export function serverlessJobs(
  app: Express,
  run: (name: Job) => Promise<void>,
  publish: (job: Job) => Promise<unknown> = (job) =>
    send("pitchside-work", job),
  defer: (work: Promise<void>) => void = waitUntil,
) {
  app.post("/internal/work/:kind", async (req, res) => {
    const name = req.params.kind as Job;
    if (
      !jobs.includes(name) ||
      !authorized(req.headers.authorization, process.env.WORKER_SECRET)
    )
      return res.sendStatus(404);
    await run(name);
    res.sendStatus(204);
  });
  app.get("/api/cron/recover", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!authorized(req.headers.authorization, process.env.CRON_SECRET))
      return res.sendStatus(401);
    await Promise.all(jobs.map(publish));
    res.sendStatus(204);
  });
  // Register the promise before responding. DB outboxes survive a failed publish.
  app.use((req, res, next) => {
    if (
      req.path.startsWith("/api/") &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(req.method)
    ) {
      const work = jobsForMutation(req.path);
      defer(
        new Promise<void>((resolve) => {
          res.once("close", () => {
            if (!res.writableFinished || res.statusCode >= 300)
              return resolve();
            void Promise.all(work.map(publish))
              .catch(() => {
                console.error(
                  "Queue wake-up failed. Scheduled recovery will retry.",
                );
              })
              .then(() => resolve());
          });
        }),
      );
    }
    next();
  });
}
