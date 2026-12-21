import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import {
  travelPreferences,
  saveTravelPreferences,
} from "../apps/api/src/travel-preferences.ts";
import { matching, profileSummary } from "../apps/api/src/domain.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
let f: RefundFixture, job: any;
const runtime = runtimePool();
async function call(
  body?: any,
  who = "practitioner",
  path = "/me/travel-preferences",
  method = body === undefined ? "GET" : "PATCH",
) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(f.people[who]?.token
        ? { authorization: "Bearer " + f.people[who].token }
        : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
const current = async () => (await call()).data;
const payload = (p: any, changes: any = {}) => ({
  expected_user_id: f.people.practitioner.id,
  expected_revision: p.revision,
  latitude: p.latitude,
  longitude: p.longitude,
  radius_km: p.radius_km,
  ...changes,
});
beforeAll(() => waitForSharedIPBudget({ api: 120, auth: 12, mfa: 5 }), 65000);
beforeAll(async () => {
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set profession='Physiotherapist',sports=array['Rugby'],preferred_counties=array['Cork'] where id=$1",
    [f.people.practitioner.id],
  );
  for (const kind of ["qualification", "insurance"])
    await pool.query(
      "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,$2,'Synthetic radius evidence','approved','2036-01-01')",
      [f.people.practitioner.id, kind],
    );
  job = await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,description,venue_latitude,venue_longitude,starts_at,arrival_at,ends_at,status) values($1,$1,'Radius preference QA','Rugby','Dublin','Synthetic venue','Synthetic travel matching fixture',53.35,-6.26,now()+interval '120 days',now()+interval '120 days',now()+interval '120 days 2 hours','open') returning *`,
    [f.people.requester.id],
  );
  f.jobs.push(job.id);
});
afterAll(async () => {
  if (f) await cleanupRefundFixture(f);
  await runtime.end();
  await pool.end();
}, 30000);

it("calculates straight-line distance including identical, antipodal, boundary and missing points", async () => {
  const r = await one(
    runtime,
    "select private.distance_km(0,0,0,1) degree,private.distance_km(53.35,-6.26,53.35,-6.26) same,private.distance_km(0,0,0,180) opposite,private.distance_km(90,180,-90,-180) poles,private.distance_km(0,0,null,0) missing",
  );
  expect(r.degree).toBeCloseTo(111.195, 2);
  expect(r.same).toBe(0);
  expect(r.opposite).toBeCloseTo(20015.114, 2);
  expect(r.poles).toBeCloseTo(r.opposite, 5);
  expect(r.missing).toBeNull();
});
it("saves a private base through the runtime API and sends a receipt without location data", async () => {
  const before = await current();
  expect(before.revision).toBe(0);
  expect(
    (
      await call(
        payload(before, { latitude: 53.35, longitude: -6.26, radius_km: 25 }),
      )
    ).status,
  ).toBe(200);
  expect(await current()).toMatchObject({
    latitude: 53.35,
    longitude: -6.26,
    radius_km: 25,
    revision: 1,
  });
  const event = await one(
    pool,
    "select * from private.outbox where event_type='profile.updated' and resource_id=$1 order by created_at desc limit 1",
    [f.people.practitioner.id],
  );
  expect(event.recipient_ids).toEqual([f.people.practitioner.id]);
  expect(event.metadata).toEqual({});
  const captured = await waitForNotificationCapture(
    event.id,
    f.people.practitioner.id,
  );
  expect(captured.delivery.body).not.toMatch(/53\.35|-6\.26/);
  const audit = await one(
    pool,
    "select detail from private.audit where event='profile.updated' and resource_id=$1 order by created_at desc limit 1",
    [f.people.practitioner.id],
  );
  expect(audit.detail).toEqual({ fields: ["travel_preferences"] });
}, 20000);
it("rejects guest, non-practitioner, switched-account and malformed requests atomically", async () => {
  const before = await current();
  expect((await call(undefined, "guest")).status).toBe(401);
  expect((await call(undefined, "requester")).status).toBe(403);
  expect((await call(payload(before), "guest")).status).toBe(401);
  expect((await call(payload(before), "requester")).status).toBe(409);
  expect(
    (
      await call(
        payload(before, { expected_user_id: f.people.requester.id }),
        "requester",
      )
    ).status,
  ).toBe(403);
  for (const v of [
    { latitude: 91 },
    { longitude: -181 },
    { radius_km: 0 },
    { radius_km: 501 },
    { radius_km: 1.5 },
    { latitude: null },
    { longitude: "-6.26" },
    { expected_revision: -1 },
    { is_admin: true },
  ])
    expect((await call(payload(before, v))).status).toBe(400);
  expect(await current()).toEqual(before);
});
it("serialises concurrent writes and keeps revisions after disabling to prevent stale overwrite", async () => {
  const before = await current();
  const outcomes = await Promise.all([
    call(payload(before, { radius_km: 30 })),
    call(payload(before, { radius_km: 40 })),
  ]);
  expect(outcomes.map((r) => r.status).sort()).toEqual([200, 409]);
  const saved = await current(),
    count = await one(
      pool,
      "select count(*) from private.outbox where resource_id=$1 and event_type='profile.updated'",
      [f.people.practitioner.id],
    );
  expect((await call(payload(saved))).data.unchanged).toBe(true);
  expect(
    await one(
      pool,
      "select count(*) from private.outbox where resource_id=$1 and event_type='profile.updated'",
      [f.people.practitioner.id],
    ),
  ).toEqual(count);
  const off = await call(
    payload(saved, { latitude: null, longitude: null, radius_km: null }),
  );
  expect(off.data).toMatchObject({
    latitude: null,
    longitude: null,
    radius_km: null,
    revision: saved.revision + 1,
  });
  expect((await call(payload(before, { radius_km: 50 }))).status).toBe(409);
});
it("uses radius instead of county for current and delayed alerts, excludes missing pins, and leaves quoting available", async () => {
  const id = f.people.practitioner.id;
  expect(await matching(runtime, job, id)).toEqual([]);
  await call(
    payload(await current(), {
      latitude: 53.35,
      longitude: -6.26,
      radius_km: 25,
    }),
  );
  expect(await matching(runtime, job, id)).toEqual([id]);
  expect(
    await matching(
      runtime,
      { ...job, venue_latitude: 51.9, venue_longitude: -8.47 },
      id,
    ),
  ).toEqual([]);
  expect(
    await matching(
      runtime,
      { ...job, venue_latitude: null, venue_longitude: null },
      id,
    ),
  ).toEqual([]);
  const event = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,processed_at) values('job.match_found','job',$1,$2,$3,now()) returning id",
    [job.id, job.owner_id, [id]],
  );
  const delivery = {
    ...f.people.practitioner,
    user_id: id,
    event_id: event.id,
    category: "DISCOVERY",
  };
  expect(await canReceive(runtime, delivery)).toBe(true);
  await call(
    payload(await current(), {
      latitude: 51.9,
      longitude: -8.47,
      radius_km: 25,
    }),
  );
  expect(await canReceive(runtime, delivery)).toBe(false);
  expect(
    (
      await call(
        { amount: 16000 },
        "practitioner",
        `/jobs/${job.id}/quotes`,
        "POST",
      )
    ).status,
  ).toBe(201);
  await call(
    payload(await current(), {
      latitude: null,
      longitude: null,
      radius_km: null,
    }),
  );
  expect(await matching(runtime, { ...job, county: "Cork" }, id)).toEqual([id]);
});
it("clears a stale venue pin on address edit and re-matches when a new point is supplied", async () => {
  await call(
    payload(await current(), {
      latitude: 53.35,
      longitude: -6.26,
      radius_km: 25,
    }),
  );
  const cleared = await call(
    { venue: "Changed synthetic venue" },
    "requester",
    `/jobs/${job.id}`,
  );
  expect(cleared.status).toBe(200);
  expect(cleared.data.venue_latitude).toBeNull();
  expect(cleared.data.venue_longitude).toBeNull();
  expect(
    (await call({ venue_latitude: 53.35 }, "requester", `/jobs/${job.id}`))
      .status,
  ).toBe(400);
  const pinned = await call(
    { venue_latitude: 53.35, venue_longitude: -6.26 },
    "requester",
    `/jobs/${job.id}`,
  );
  expect(pinned.status).toBe(200);
  const notices = await rows(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type='job.match_found' order by created_at desc",
    [job.id],
  );
  expect(notices[0].recipient_ids).toContain(f.people.practitioner.id);
  expect(notices[0].metadata.fixture_version).toBe(pinned.data.version);
});
it("exposes the base only in the owner endpoint/export, never through marketplace or direct client database roles", async () => {
  const id = f.people.practitioner.id;
  for (const full of [false, true]) {
    const p = await profileSummary(runtime, id, full);
    expect(p).not.toHaveProperty("latitude");
    expect(p).not.toHaveProperty("travel_preferences");
  }
  const archive = JSON.parse((await buildAccountExport(runtime, id)).payload);
  expect(archive.sections.travel_preferences[0]).toMatchObject({
    latitude: 53.35,
    longitude: -6.26,
    radius_km: 25,
  });
  for (const role of ["anon", "authenticated"]) {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("set local role " + role);
      await expect(
        c.query("select * from private.practitioner_travel_preferences"),
      ).rejects.toThrow();
    } finally {
      await c.query("rollback");
      c.release();
    }
  }
});
it("rolls back location changes if their event cannot persist", async () => {
  const before = await current(),
    c = await runtime.connect();
  try {
    await c.query("begin");
    const db = {
      query: async (sql: any, values?: any) => {
        if (String(sql).startsWith("insert into private.outbox"))
          throw Error("Synthetic event failure");
        return c.query(sql, values);
      },
    } as any;
    await expect(
      saveTravelPreferences(
        db,
        f.people.practitioner.id,
        payload(before, { latitude: 54 }),
      ),
    ).rejects.toThrow("Synthetic event failure");
  } finally {
    await c.query("rollback");
    c.release();
  }
  expect(await current()).toEqual(before);
});
it("removes the private base on account closure and rejects later writes", async () => {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query(
      "update public.profiles set account_state='closed' where id=$1",
      [f.people.practitioner.id],
    );
    expect(
      (await travelPreferences(c, f.people.practitioner.id)).revision,
    ).toBe(0);
    await expect(
      saveTravelPreferences(
        c,
        f.people.practitioner.id,
        payload(
          { revision: 0 },
          { latitude: 53.35, longitude: -6.26, radius_km: 25 },
        ),
      ),
    ).rejects.toThrow("active practitioner");
  } finally {
    await c.query("rollback");
    c.release();
  }
});

it("returns the organiser venue pin to booking parties without substituting the practitioner's private base", async () => {
  const { b } = await paidRefundBooking(f);
  await pool.query(
    "update public.jobs set venue_latitude=51.9,venue_longitude=-8.47 where id=$1",
    [b.job_id],
  );
  for (const who of ["requester", "practitioner"]) {
    const detail = await call(undefined, who, `/bookings/${b.id}`);
    expect(detail.status, detail.data.error).toBe(200);
    expect(detail.data).toMatchObject({
      venue_latitude: 51.9,
      venue_longitude: -8.47,
    });
    expect(detail.data).not.toHaveProperty("travel_preferences");
  }
  expect((await call(undefined, "guest", `/bookings/${b.id}`)).status).toBe(
    401,
  );
});
