import { beforeAll, afterAll, afterEach, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { getJob } from "../apps/api/src/domain.ts";
import { payAdvert } from "../apps/api/src/advert-lifecycle.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import {
  StripeAdvertProvider,
  type AdvertProvider,
} from "../apps/api/src/payments/advert-provider.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
let f: RefundFixture;
const runtime = runtimePool(),
  platform = "acct_advert_test_platform";
const actor = (who = "requester") => ({
  ...f.people[who],
  auth_session_id: JSON.parse(
    Buffer.from(f.people[who].token.split(".")[1], "base64url").toString(),
  ).session_id,
});
const input = (j: any) => ({
  expected_cycle: j.advert_cycle,
  expected_version: j.version,
});
async function job() {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Advert order QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.requester.id],
  );
  f.jobs.push(j.id);
  return j;
}
const order = (id: string) =>
  one(pool, "select * from private.advert_payment_orders where job_id=$1", [
    id,
  ]);
class Provider implements AdvertProvider {
  accountId = platform;
  calls: string[] = [];
  reads = 0;
  checked = 0;
  results = new Map<string, any>();
  async verifyAccount() {
    this.checked++;
  }
  async createIntent(a: any) {
    this.calls.push(a.id);
    const id = "pi_advert_" + a.id.replaceAll("-", "");
    const value = this.results.get(id) || {
      id,
      livemode: false,
      status: "requires_payment_method",
      client_secret: id + "_secret_PRIVATE_TEST",
      amount: a.amount,
      currency: a.currency,
      metadata: { advert_order_id: a.id, job_id: a.job_id },
    };
    this.results.set(id, value);
    return value;
  }
  async retrieveIntent(id: string) {
    this.reads++;
    return this.results.get(id);
  }
}
beforeAll(async () => {
  f = await createRefundFixture();
});
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from private.advert_payment_orders where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await cleanupRefundFixture(f);
  }
  await runtime.end();
  await pool.end();
}, 30000);
it("creates a server-priced bound order, retrieves it on retry and never publishes from an unsigned success response", async () => {
  const j = await job(),
    p = new Provider();
  const a = await prepareAdvertOrder(actor(), j.id, input(j), p);
  expect(a).toMatchObject({
    amount: 4900,
    currency: "eur",
    cycle: 1,
    publication_confirmed: false,
  });
  const saved = await order(j.id);
  expect(saved).toMatchObject({
    job_version: j.version,
    payer_id: f.people.requester.id,
    duration_days: 30,
    platform_id: platform,
    status: "pending",
  });
  expect(JSON.stringify(saved)).not.toContain("PRIVATE_TEST");
  const b = await prepareAdvertOrder(actor(), j.id, input(j), p);
  expect(b.order_id).toBe(a.order_id);
  expect(p.calls).toHaveLength(1);
  expect(p.reads).toBe(1);
  p.results.get(saved.provider_object_id).status = "succeeded";
  expect(await prepareAdvertOrder(actor(), j.id, input(j), p)).toMatchObject({
    status: "succeeded",
    client_secret: null,
    publication_confirmed: false,
  });
  expect(
    await one(pool, "select status,advert_cycle from public.jobs where id=$1", [
      j.id,
    ]),
  ).toEqual({ status: "awaiting_payment", advert_cycle: 0 });
  expect(
    await rows(pool, "select id from public.payments where job_id=$1", [j.id]),
  ).toEqual([]);
});
it("retries a lost create response with the same original order and keeps only one provider object", async () => {
  const j = await job(),
    p = new Provider(),
    create = p.createIntent.bind(p);
  let lost = true;
  p.createIntent = async (a) => {
    const r = await create(a);
    if (lost) {
      lost = false;
      throw Error("PRIVATE_PROVIDER_ERROR");
    }
    return r;
  };
  await expect(
    prepareAdvertOrder(actor(), j.id, input(j), p),
  ).rejects.toMatchObject({ status: 503 });
  const id = (await order(j.id)).id;
  expect((await prepareAdvertOrder(actor(), j.id, input(j), p)).order_id).toBe(
    id,
  );
  expect(p.calls).toEqual([id, id]);
  expect(p.results.size).toBe(1);
});
it("serializes simultaneous preparations before contacting the provider", async () => {
  const j = await job(),
    p = new Provider();
  let release!: () => void, entered!: () => void;
  const arrived = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r));
  p.verifyAccount = async () => {
    entered();
    await gate;
  };
  const first = prepareAdvertOrder(actor(), j.id, input(j), p);
  await arrived;
  try {
    await expect(
      prepareAdvertOrder(actor(), j.id, input(j), p),
    ).rejects.toMatchObject({ status: 409 });
  } finally {
    release();
    await first;
  }
  expect(p.calls).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select id from private.advert_payment_orders where job_id=$1",
      [j.id],
    ),
  ).toHaveLength(1);
});
it.each([
  { amount: 1 },
  { currency: "usd" },
  { livemode: true },
  { metadata: { advert_order_id: "wrong", job_id: "wrong" } },
  { status: "requires_capture" },
])(
  "holds mismatched provider evidence without returning a secret: %j",
  async (patch) => {
    const j = await job(),
      p = new Provider(),
      create = p.createIntent.bind(p);
    p.createIntent = async (a) => ({ ...(await create(a)), ...patch });
    await expect(
      prepareAdvertOrder(actor(), j.id, input(j), p),
    ).rejects.toMatchObject({ status: 502 });
    expect(await order(j.id)).toMatchObject({
      status: "review_required",
      review_reason: "response_mismatch",
      provider_object_id: null,
    });
  },
);
it("rechecks authority after platform verification before creating an intent", async () => {
  const j = await job(),
    p = new Provider();
  p.verifyAccount = async () => {
    await pool.query("update public.jobs set owner_id=$2 where id=$1", [
      j.id,
      f.people.practitioner.id,
    ]);
  };
  await expect(
    prepareAdvertOrder(actor(), j.id, input(j), p),
  ).rejects.toMatchObject({ status: 403 });
  expect(p.calls).toHaveLength(0);
  expect((await order(j.id)).provider_object_id).toBeNull();
});
it("retains the provider mapping but withholds the secret when ownership changes during creation", async () => {
  const j = await job(),
    p = new Provider(),
    create = p.createIntent.bind(p);
  p.createIntent = async (a) => {
    const r = await create(a);
    await pool.query("update public.jobs set owner_id=$2 where id=$1", [
      j.id,
      f.people.practitioner.id,
    ]);
    return r;
  };
  await expect(
    prepareAdvertOrder(actor(), j.id, input(j), p),
  ).rejects.toMatchObject({ status: 403 });
  expect((await order(j.id)).provider_object_id).toMatch(/^pi_advert_/);
  expect(p.calls).toHaveLength(1);
});
it("rejects stale sessions, client money, changed platform and changed advert versions", async () => {
  const j = await job(),
    p = new Provider();
  await expect(
    prepareAdvertOrder(
      { ...actor(), auth_session_id: randomUUID() },
      j.id,
      input(j),
      p,
    ),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    prepareAdvertOrder(actor(), j.id, { ...input(j), amount: 1 }, p),
  ).rejects.toThrow();
  expect(await order(j.id)).toBeUndefined();
  await prepareAdvertOrder(actor(), j.id, input(j), p);
  const other = new Provider();
  other.accountId = "acct_other";
  await expect(
    prepareAdvertOrder(actor(), j.id, input(j), other),
  ).rejects.toMatchObject({ status: 409 });
  expect(other.checked).toBe(0);
  await pool.query("update public.jobs set version=version+1 where id=$1", [
    j.id,
  ]);
  await expect(
    prepareAdvertOrder(actor(), j.id, input(j), p),
  ).rejects.toMatchObject({ status: 409 });
});
it("holds an unbound order outside the safe idempotency window instead of creating another charge", async () => {
  const j = await job(),
    p = new Provider();
  await pool.query(
    "insert into private.advert_payment_orders(job_id,payer_id,target_cycle,job_version,amount,currency,duration_days,policy_version,platform_id,create_started_at) values($1,$2,1,$3,4900,'eur',30,'draft-v2',$4,clock_timestamp()-interval '24 hours')",
    [j.id, f.people.requester.id, j.version, platform],
  );
  await expect(
    prepareAdvertOrder(actor(), j.id, input(j), p),
  ).rejects.toMatchObject({ status: 409 });
  expect(await order(j.id)).toMatchObject({
    status: "review_required",
    review_reason: "idempotency_window_expired",
  });
  expect(p.checked).toBe(0);
  expect(p.calls).toHaveLength(0);
});
it("prevents switching an existing provider order to simulated publication and protects its immutable binding", async () => {
  const j = await job(),
    p = new Provider();
  await prepareAdvertOrder(actor(), j.id, input(j), p);
  const a = await order(j.id);
  await expect(
    transaction(async (db) =>
      payAdvert(
        db,
        await getJob(db, j.id, true),
        f.people.requester.id,
        false,
        0,
        null,
      ),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    runtime.query(
      "update private.advert_payment_orders set amount=1 where id=$1",
      [a.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query(
      "update private.advert_payment_orders set provider_object_id='pi_remapped' where id=$1",
      [a.id],
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    runtime.query("delete from private.advert_payment_orders where id=$1", [
      a.id,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  for (const role of ["anon", "authenticated"])
    expect(
      (
        await one(
          pool,
          "select has_table_privilege($1,'private.advert_payment_orders','SELECT') allowed",
          [role],
        )
      ).allowed,
    ).toBe(false);
});
it("uses the real Stripe SDK with an intercepted transport and immutable advert idempotency metadata", async () => {
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
  vi.stubEnv("STRIPE_ACCOUNT_ID", platform);
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_advert_transport");
  const calls: any[] = [];
  const provider = new StripeAdvertProvider(
    Stripe.createFetchHttpClient(async (url, init) => {
      calls.push({
        url: String(url),
        body: new URLSearchParams(String(init?.body || "")),
        headers: new Headers(init?.headers),
      });
      return new Response(
        JSON.stringify(
          String(url).endsWith("/account")
            ? { id: platform }
            : {
                id: "pi_synthetic",
                status: "requires_payment_method",
                client_secret: "pi_synthetic_secret_test",
                amount: 4900,
                currency: "eur",
                livemode: false,
              },
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }),
  );
  await provider.verifyAccount();
  const id = randomUUID(),
    jobId = randomUUID();
  await provider.createIntent({
    id,
    job_id: jobId,
    amount: 4900,
    currency: "eur",
  });
  const call = calls.at(-1);
  expect(call.headers.get("Idempotency-Key")).toBe(
    `pitchside:advert-intent:${id}`,
  );
  expect(call.body.get("metadata[advert_order_id]")).toBe(id);
  expect(call.body.get("metadata[job_id]")).toBe(jobId);
  expect(call.body.get("amount")).toBe("4900");
  expect(call.body.has("metadata[booking_id]")).toBe(false);
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_forbidden");
  expect(() => new StripeAdvertProvider()).toThrow();
});

it("quarantines a retrieval that returns a different intent instead of accepting an otherwise matching secret", async () => {
  const j = await job(),
    p = new Provider();
  await prepareAdvertOrder(actor(), j.id, input(j), p);
  const saved = await order(j.id);
  p.results.get(saved.provider_object_id).id = "pi_changed";
  await expect(
    prepareAdvertOrder(actor(), j.id, input(j), p),
  ).rejects.toMatchObject({ status: 502 });
  expect(await order(j.id)).toMatchObject({
    status: "review_required",
    review_reason: "response_mismatch",
    provider_object_id: saved.provider_object_id,
  });
});
