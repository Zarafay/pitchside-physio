import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import { payAdvert } from "../apps/api/src/advert-lifecycle.ts";
import { getJob } from "../apps/api/src/domain.ts";
import { prepareAdvertOrder } from "../apps/api/src/payments/advert-orders.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";

let f: RefundFixture, original: any, priorBooking: any;
const changed = {
  fixturePlatformFeeMinor: 2100,
  advertPriceMinor: 6500,
  advertDurationDays: 45,
  reservationMinutes: 25,
};
const why = "Synthetic marketplace settings verification";
async function api(path: string, body?: any, who = "admin") {
  const r = await fetch("http://127.0.0.1:4100/api/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(who ? { Authorization: `Bearer ${f.people[who].token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
const state = async () => (await api("admin/marketplace-settings")).data;
const current = async () =>
  (await api("marketplace-policy", undefined, "")).data;
async function save(values = changed, action = "publish", extra = {}) {
  return api("admin/marketplace-settings", {
    revision: (await state()).revision,
    values,
    action,
    reason: why,
    ...extra,
  });
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 100, auth: 4, mfa: 3 });
  original = await one(
    pool,
    "select * from private.marketplace_settings where id",
  );
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from private.marketplace_setting_versions where effective_at>now() and cancelled_at is null",
      )
    ).n,
  ).toBe(0);
  f = await createRefundFixture();
  priorBooking = await paidRefundBooking(f);
  await pool.query(
    "update public.profiles set profession='Physiotherapist' where id=$1",
    [f.people.practitioner.id],
  );
  for (const kind of ["qualification", "insurance"])
    await pool.query(
      "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,$2,'Synthetic settings evidence','approved','2036-01-01')",
      [f.people.practitioner.id, kind],
    );
}, 65000);
afterAll(async () => {
  if (original && f) {
    await transaction(async (db) => {
      await db.query(
        "delete from private.marketplace_setting_versions where revision>$1 and actor_id=$2",
        [original.revision, f.people.admin.id],
      );
      await db.query(
        "update private.marketplace_settings set revision=$1,draft=$2,updated_at=$3 where id",
        [original.revision, original.draft, original.updated_at],
      );
    });
    await pool.query("delete from public.credentials where user_id=$1", [
      f.people.practitioner.id,
    ]);
    f.bookings = (
      await rows(
        pool,
        "select id from public.bookings where job_id=any($1::uuid[])",
        [f.jobs],
      )
    ).map((b) => b.id);
    await pool.query(
      "delete from private.advert_payment_orders where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await pool.query(
      "delete from public.payments where job_id=any($1::uuid[])",
      [f.jobs],
    );
    await cleanupRefundFixture(f);
  }
  await pool.end();
}, 30000);
it("requires MFA administrator access and rejects malformed or stale settings", async () => {
  const body = {
    revision: original.revision,
    values: changed,
    action: "publish",
    reason: why,
  };
  for (const who of ["", "practitioner", "password"]) {
    expect(
      (await api("admin/marketplace-settings", undefined, who)).status,
    ).toBe(who ? 403 : 401);
    expect((await api("admin/marketplace-settings", body, who)).status).toBe(
      who ? 403 : 401,
    );
  }
  for (const values of [
    { ...changed, reservationMinutes: 0 },
    { ...changed, advertDurationDays: 1.5 },
    { ...changed, fixturePlatformFeeMinor: -1 },
    { ...changed, approvedForLaunch: true },
  ])
    expect(
      (await api("admin/marketplace-settings", { ...body, values })).status,
    ).toBe(400);
  expect(
    (
      await api("admin/marketplace-settings", {
        ...body,
        revision: original.revision + 100,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await api("admin/marketplace-settings", {
        ...body,
        effective_at: new Date(0).toISOString(),
      })
    ).status,
  ).toBe(400);
});
it("keeps draft changes private and publishes a new runtime policy without changing paid bookings", async () => {
  const before = await current();
  expect((await save(changed, "draft")).status).toBe(200);
  expect(await current()).toEqual(before);
  expect((await state()).draft).toEqual(changed);
  expect((await save()).status).toBe(200);
  expect(await current()).toMatchObject({
    ...changed,
    approvedForLaunch: false,
    currency: "EUR",
  });
  expect(
    (
      await one(pool, "select platform_fee from public.bookings where id=$1", [
        priorBooking.b.id,
      ])
    ).platform_fee,
  ).toBe(1500);
});
it("snapshots the current fee, reservation time and policy on actual quote selection", async () => {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status) values($1,$1,'Settings fixture QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '60 days 2 hours','open') returning *",
    [f.people.requester.id],
  );
  f.jobs.push(j.id);
  const q = await one(
    pool,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,16000,'Synthetic practitioner',$3) returning *",
    [j.id, f.people.practitioner.id, j.version],
  );
  const r = await api(
    `quotes/${q.id}/select`,
    { version: q.version },
    "requester",
  );
  if (r.data.id) f.bookings.push(r.data.id);
  expect(r.status, JSON.stringify(r.data)).toBe(200);
  const b = await one(
    pool,
    "select *,extract(epoch from reserved_until-now())::int remaining from public.bookings where id=$1",
    [r.data.id],
  );
  expect(b.platform_fee).toBe(changed.fixturePlatformFeeMinor);
  expect(b.policy_version).toBe((await current()).version);
  expect(b.remaining).toBeGreaterThan(24 * 60);
  expect(b.remaining).toBeLessThanOrEqual(25 * 60);
  await save({ ...changed, fixturePlatformFeeMinor: 2200 });
  expect(
    (
      await one(pool, "select platform_fee from public.bookings where id=$1", [
        b.id,
      ])
    ).platform_fee,
  ).toBe(2100);
});
it("prices new advert periods at current settings, rejects stale review and preserves paid retries", async () => {
  const j = await one(
    pool,
    "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Settings advert QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
    [f.people.requester.id],
  );
  f.jobs.push(j.id);
  const pay = (version: string) =>
    transaction(async (db) =>
      payAdvert(
        db,
        await getJob(db, j.id, true),
        f.people.requester.id,
        false,
        0,
        null,
        version,
      ),
    );
  await expect(pay("obsolete-policy")).rejects.toThrow("pricing changed");
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from public.payments where job_id=$1",
        [j.id],
      )
    ).n,
  ).toBe(0);
  const version = (await current()).version;
  await pay(version);
  const paid = await one(
    pool,
    "select *,extract(epoch from advert_expires_at-now())/86400 duration from public.jobs where id=$1",
    [j.id],
  );
  expect(Number(paid.duration)).toBeGreaterThan(44.99);
  expect(Number(paid.duration)).toBeLessThanOrEqual(45);
  expect(
    (
      await one(pool, "select amount from public.payments where job_id=$1", [
        j.id,
      ])
    ).amount,
  ).toBe(6500);
  await save({ ...changed, advertPriceMinor: 7000, advertDurationDays: 60 });
  expect(await pay(version)).toMatchObject({ replayed: true });
  expect(
    (
      await one(pool, "select advert_expires_at from public.jobs where id=$1", [
        j.id,
      ])
    ).advert_expires_at,
  ).toEqual(paid.advert_expires_at);
  expect(
    (
      await one(
        pool,
        "select count(*)::int n from public.payments where job_id=$1",
        [j.id],
      )
    ).n,
  ).toBe(1);
});
it("schedules without early activation, cancels with history and rejects stale cancellation", async () => {
  const before = await current();
  const r = await save(changed, "publish", {
    effective_at: new Date(Date.now() + 3600000).toISOString(),
  });
  expect(r.status).toBe(200);
  expect(await current()).toEqual(before);
  expect((await save()).status).toBe(409);
  const s = await state();
  expect(s.next.revision).toBe(r.data.revision);
  const body = {
    revision: s.revision,
    scheduled_revision: s.next.revision,
    reason: why,
  };
  expect((await api("admin/marketplace-settings/cancel", body)).status).toBe(
    200,
  );
  expect((await api("admin/marketplace-settings/cancel", body)).status).toBe(
    409,
  );
  expect((await state()).next).toBeNull();
  expect(
    (await state()).history.find((v: any) => v.revision === s.next.revision)
      .cancelled_at,
  ).toBeTruthy();
  expect(await current()).toEqual(before);
});
it("selects a scheduled version when its effective time arrives without requiring a worker", async () => {
  const r = await save(changed, "publish", {
    effective_at: new Date(Date.now() + 3600000).toISOString(),
  });
  expect(r.status).toBe(200);
  await pool.query(
    "update private.marketplace_setting_versions set effective_at=now() where revision=$1 and actor_id=$2",
    [r.data.revision, f.people.admin.id],
  );
  expect(await current()).toMatchObject({
    ...changed,
    revision: r.data.revision,
  });
  expect((await state()).next).toBeNull();
});

it("preserves an existing provider order snapshot while new orders use the new price and duration", async () => {
  const makeJob = async () => {
    const j = await one(
      pool,
      "insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,cover_type,status) values($1,$1,'Settings provider order QA','Rugby','Dublin','Synthetic venue',now()+interval '60 days',now()+interval '60 days',now()+interval '120 days','seasonal','awaiting_payment') returning *",
      [f.people.requester.id],
    );
    f.jobs.push(j.id);
    return j;
  };
  const intents = new Map<string, any>();
  const provider = {
    accountId: "acct_settings_test_platform",
    async verifyAccount() {},
    async createIntent(a: any) {
      const id = "pi_settings_" + a.id.replaceAll("-", "");
      const intent = {
        id,
        livemode: false,
        status: "requires_payment_method",
        client_secret: id + "_secret_TEST",
        amount: a.amount,
        currency: a.currency,
        metadata: { advert_order_id: a.id, job_id: a.job_id },
      };
      intents.set(id, intent);
      return intent;
    },
    async retrieveIntent(id: string) {
      return intents.get(id);
    },
  };
  const actor = {
    ...f.people.requester,
    auth_session_id: JSON.parse(
      Buffer.from(
        f.people.requester.token.split(".")[1],
        "base64url",
      ).toString(),
    ).session_id,
  };
  const order = (j: any) =>
    prepareAdvertOrder(
      actor,
      j.id,
      { expected_cycle: j.advert_cycle, expected_version: j.version },
      provider,
    );
  const first = await makeJob();
  const before = await order(first);
  expect(before.amount).toBe(6500);
  expect(
    (await save({ ...changed, advertPriceMinor: 7200, advertDurationDays: 50 }))
      .status,
  ).toBe(200);
  expect((await order(first)).amount).toBe(6500);
  expect(
    await one(
      pool,
      "select amount,duration_days from private.advert_payment_orders where job_id=$1",
      [first.id],
    ),
  ).toMatchObject({ amount: 6500, duration_days: 45 });
  const second = await makeJob();
  expect((await order(second)).amount).toBe(7200);
  expect(
    await one(
      pool,
      "select amount,duration_days from private.advert_payment_orders where job_id=$1",
      [second.id],
    ),
  ).toMatchObject({ amount: 7200, duration_days: 50 });
});
