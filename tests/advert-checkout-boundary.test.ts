import express from "express";
import { beforeAll, afterAll, afterEach, expect, it, vi } from "vitest";
import { pool, one, rows } from "../apps/api/src/db.ts";
import { identify } from "../apps/api/src/auth.ts";
import { jobsRoutes } from "../apps/api/src/routes-jobs.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
let f: RefundFixture,
  server: ReturnType<ReturnType<typeof express>["listen"]>,
  base: string;
beforeAll(async () => {
  f = await createRefundFixture();
  const app = express();
  app.use(express.json());
  app.use(identify);
  jobsRoutes(app);
  app.use((error: any, _req: any, res: any, _next: any) =>
    res
      .status(error.status || (error.name === "ZodError" ? 400 : 500))
      .json({ error: "rejected" }),
  );
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as any).port}/api/v1`;
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((e) => (e ? reject(e) : resolve())),
    );
  if (f) {
    await pool.query(
      "delete from public.payments where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await cleanupRefundFixture(f);
  }
  await pool.end();
}, 30000);
async function job() {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Advert checkout QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.requester.id],
  );
  f.jobs.push(j.id);
  return j;
}
async function api(id: string, suffix = "", body?: any) {
  const r = await fetch(`${base}/jobs/${id}${suffix}`, {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${f.people.requester.token}`,
      "content-type": "application/json",
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function unchanged(j: any, cycle = 0, count = 0) {
  expect(
    (
      await one(pool, "select advert_cycle from public.jobs where id=$1", [
        j.id,
      ])
    ).advert_cycle,
  ).toBe(cycle);
  expect(
    await rows(pool, "select id from public.payments where job_id=$1", [j.id]),
  ).toHaveLength(count);
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type in('advert.payment_failed','advert.refund_updated')",
      [j.id],
    ),
  ).toHaveLength(0);
}
it("rejects simulation over actual HTTP when booking payments use Stripe or the payment mode is unavailable", async () => {
  const j = await job();
  for (const mode of ["stripe_test", "stripe_live", "", undefined]) {
    vi.stubEnv("PAYMENT_PROVIDER", mode);
    expect((await api(j.id)).data.advert_checkout).toMatchObject({
      available: false,
      mode: "unavailable",
    });
    expect(
      (await api(j.id, "/advert-payment", { simulate: true })).status,
    ).toBe(503);
    await unchanged(j);
  }
});
it("keeps local publication available but refuses renewal in a provider configuration", async () => {
  const j = await job();
  vi.stubEnv("PAYMENT_PROVIDER", "local_simulator");
  expect((await api(j.id)).data.advert_checkout).toEqual({
    mode: "local_simulator",
    available: true,
  });
  expect(
    (await api(j.id, "/advert-payment", { simulate: true, amount: 1 })).status,
  ).toBe(400);
  expect((await api(j.id, "/advert-payment", { simulate: true })).status).toBe(
    200,
  );
  await pool.query(
    "update public.jobs set status='expired',advert_expires_at=now()-interval '1 hour',application_deadline=now()-interval '1 hour' where id=$1",
    [j.id],
  );
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  expect(
    (await api(j.id, "/advert-renewal", { simulate: true, expected_cycle: 1 }))
      .status,
  ).toBe(503);
  await unchanged(j, 1, 1);
});
it("does not mistake a provider receipt for a local simulation replay", async () => {
  const j = await job();
  vi.stubEnv("PAYMENT_PROVIDER", "local_simulator");
  expect((await api(j.id, "/advert-payment", { simulate: true })).status).toBe(
    200,
  );
  await pool.query(
    "update public.payments set provider='stripe_test' where job_id=$1",
    [j.id],
  );
  expect((await api(j.id, "/advert-payment", { simulate: true })).status).toBe(
    409,
  );
  await unchanged(j, 1, 1);
});
