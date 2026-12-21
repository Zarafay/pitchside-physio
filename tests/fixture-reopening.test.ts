import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows, transaction } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import {
  fixturePublicationContext,
  reopenFixture,
} from "../apps/api/src/fixture-reopening.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
const runtime = runtimePool();
let f: RefundFixture;
const organisations: string[] = [];
beforeAll(async () => {
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set profession='Physiotherapist',sports=array['Rugby'],preferred_counties=array['Dublin'],notifications=notifications||'{\"discovery\":true}'::jsonb where id=$1",
    [f.people.practitioner.id],
  );
  for (const kind of ["qualification", "insurance"])
    await pool.query(
      "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,$2,'Synthetic reopening evidence','approved','2036-01-01')",
      [f.people.practitioner.id, kind],
    );
});
afterAll(async () => {
  if (f) {
    await pool.query(
      "delete from public.availability_blocks where user_id=$1",
      [f.people.practitioner.id],
    );
    await pool.query("delete from public.credentials where user_id=$1", [
      f.people.practitioner.id,
    ]);
    await cleanupRefundFixture(f, { organisations });
  }
  await runtime.end();
  await pool.end();
});
async function api(path: string, role = "requester", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(role === "guest"
        ? {}
        : { Authorization: `Bearer ${f.people[role].token}` }),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, data: await r.json() };
}
async function fixture() {
  const j = await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status)
 values($1,$1,'Reopening QA fixture','Rugby','Dublin','Synthetic venue',now()+($2*interval '1 day'),now()+($2*interval '1 day')-interval '30 minutes',now()+($2*interval '1 day')+interval '2 hours','closed') returning *`,
    [f.people.requester.id, ++f.slot],
  );
  f.jobs.push(j.id);
  return j;
}
const event = async (j: any, type = "job.reopened") =>
  one(
    pool,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc limit 1",
    [j.id, type],
  );
const reopen = (j: any, role = "requester", v = j.version) =>
  api(`/jobs/${j.id}/reopen`, role, { expected_version: v });
it("concurrent duplicate commands reopen once, invalidate old quotes and capture owner/matched/reconfirmation emails", async () => {
  const j = await fixture();
  await pool.query(
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,16000,'Practitioner QA',$3)",
    [j.id, f.people.practitioner.id, j.version],
  );
  const result = await Promise.all([reopen(j), reopen(j)]);
  expect(result.map((r) => r.status)).toEqual([200, 200]);
  expect(result.map((r) => r.data.replayed).sort()).toEqual([false, true]);
  expect(
    await one(pool, "select * from public.jobs where id=$1", [j.id]),
  ).toMatchObject({ status: "open", version: j.version + 1 });
  expect(
    await rows(
      pool,
      "select * from private.fixture_reopen_commands where job_id=$1",
      [j.id],
    ),
  ).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select * from private.audit where resource_id=$1 and event='job.reopened'",
      [j.id],
    ),
  ).toHaveLength(1);
  expect(
    await rows(
      pool,
      "select * from private.outbox where resource_id=$1 and event_type='job.reopened'",
      [j.id],
    ),
  ).toHaveLength(1);
  expect(
    (await one(pool, "select * from public.quotes where job_id=$1", [j.id]))
      .status,
  ).toBe("stale");
  const owner = await waitForNotificationCapture(
    (await event(j)).id,
    f.people.requester.id,
  );
  expect(owner.delivery.body).toContain("open again");
  expect(owner.delivery.href).toBe(`/jobs/${j.id}`);
  await waitForNotificationCapture(
    (await event(j, "job.match_found")).id,
    f.people.practitioner.id,
  );
  await waitForNotificationCapture(
    (await event(j, "quote.reconfirmation_needed")).id,
    f.people.practitioner.id,
  );
  const quote = await api(`/jobs/${j.id}/quotes`, "practitioner", {
    amount: 17500,
  });
  expect(quote.status).toBe(201);
  expect(quote.data.job_version).toBe(j.version + 1);
  expect(
    await fixturePublicationContext(
      pool,
      await event(j, "quote.reconfirmation_needed"),
      f.people.practitioner.id,
    ),
  ).toBeNull();
}, 30000);
it.each(["guest", "practitioner", "password"])(
  "denies %s access without an event or command",
  async (role) => {
    const j = await fixture();
    expect((await reopen(j, role)).status).toBe(role === "guest" ? 401 : 403);
    expect(await event(j)).toBeUndefined();
    expect(
      await rows(
        pool,
        "select 1 from private.fixture_reopen_commands where job_id=$1",
        [j.id],
      ),
    ).toHaveLength(0);
  },
);
it("rejects stale versions, malformed commands and attempts to bypass advert payment", async () => {
  const j = await fixture();
  expect((await reopen(j, "requester", j.version + 1)).status).toBe(409);
  expect(
    (
      await api(`/jobs/${j.id}/reopen`, "requester", {
        expected_version: j.version,
        simulate: true,
      })
    ).status,
  ).toBe(400);
  await pool.query("update public.jobs set cover_type='seasonal' where id=$1", [
    j.id,
  ]);
  expect((await reopen(j)).status).toBe(409);
  expect(await event(j)).toBeUndefined();
});
it.each(["past", "removed", "open"])(
  "cannot reopen %s fixtures",
  async (kind) => {
    const j = await fixture();
    if (kind === "past")
      await pool.query(
        "update public.jobs set arrival_at=clock_timestamp()-interval '1 hour' where id=$1",
        [j.id],
      );
    if (kind === "removed")
      await pool.query(
        "update public.jobs set removed_at=clock_timestamp(),removed_by=$2,removal_reason='Synthetic removal' where id=$1",
        [j.id, f.people.admin.id],
      );
    if (kind === "open")
      await pool.query("update public.jobs set status='open' where id=$1", [
        j.id,
      ]);
    expect((await reopen(j)).status).toBe(409);
    expect((await api(`/jobs/${j.id}`)).data.can_reopen_fixture).toBe(false);
  },
);
it("does not reopen previously booked fixtures, including cancelled bookings", async () => {
  const pair = await paidRefundBooking(f);
  const j = await one(pool, "select * from public.jobs where id=$1", [
    pair.j.id,
  ]);
  await pool.query("update public.jobs set status='closed' where id=$1", [
    j.id,
  ]);
  expect((await reopen(j)).status).toBe(409);
  await pool.query(
    "update public.bookings set status='cancelled' where job_id=$1",
    [j.id],
  );
  expect((await reopen(j)).status).toBe(409);
});
it("stale closure/reopening notices cannot cross publication versions and replay cannot reopen a later closure", async () => {
  const j = await fixture();
  await reopen(j);
  const e = await event(j);
  const d = {
    ...f.people.requester,
    user_id: f.people.requester.id,
    category: "SERVICE",
    channel: "email",
    event_id: e.id,
  };
  expect(await canReceive(pool, d)).toBe(true);
  expect(
    (
      await api(`/jobs/${j.id}/close`, "requester", {
        expected_version: j.version,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await api(`/jobs/${j.id}/close`, "requester", {
        expected_version: j.version + 1,
      })
    ).status,
  ).toBe(200);
  expect(await canReceive(pool, d)).toBe(false);
  expect((await reopen(j)).data).toMatchObject({
    status: "closed",
    replayed: true,
  });
  const close = await event(j, "job.closed");
  await reopen(j, "requester", j.version + 2);
  expect(
    await fixturePublicationContext(pool, close, f.people.requester.id),
  ).toBeNull();
  expect(
    await rows(
      pool,
      "select id from private.outbox where resource_id=$1 and event_type='job.reopened'",
      [j.id],
    ),
  ).toHaveLength(2);
});
it("discovery notices recheck current preference, availability and original audience at fanout and send", async () => {
  const j = await fixture();
  await reopen(j);
  const e = await event(j, "job.match_found");
  expect(
    await fixturePublicationContext(pool, e, f.people.practitioner.id),
  ).not.toBeNull();
  expect(
    await fixturePublicationContext(pool, e, f.people.admin.id),
  ).toBeNull();
  await pool.query(
    "update public.profiles set notifications=notifications||'{\"discovery\":false}'::jsonb where id=$1",
    [f.people.practitioner.id],
  );
  expect(
    await fixturePublicationContext(pool, e, f.people.practitioner.id),
  ).toBeNull();
  await pool.query(
    "update public.profiles set notifications=notifications||'{\"discovery\":true}'::jsonb where id=$1",
    [f.people.practitioner.id],
  );
  await pool.query(
    "insert into public.availability_blocks(user_id,starts_at,ends_at) values($1,$2,$3)",
    [f.people.practitioner.id, j.arrival_at, j.ends_at],
  );
  expect(
    await fixturePublicationContext(pool, e, f.people.practitioner.id),
  ).toBeNull();
});
it("runtime command receipts cannot be changed and authenticated users cannot read them", async () => {
  const j = await fixture();
  await reopen(j);
  expect(
    (await runtime.query("select current_user as role")).rows[0].role,
  ).toBe("pitchside_api");
  expect(
    (
      await runtime.query(
        "select * from private.fixture_reopen_commands where job_id=$1",
        [j.id],
      )
    ).rowCount,
  ).toBe(1);
  for (const sql of [
    "update private.fixture_reopen_commands set from_version=999 where job_id=$1",
    "delete from private.fixture_reopen_commands where job_id=$1",
  ])
    await expect(runtime.query(sql, [j.id])).rejects.toMatchObject({
      code: "42501",
    });
  const browserAccess = await one(
    pool,
    "select has_schema_privilege('authenticated','private','usage') and has_table_privilege('authenticated','private.fixture_reopen_commands','select') as allowed",
  );
  expect(browserAccess.allowed).toBe(false);
});
it("current organisation access is required on replay and future delivery is denied after access removal", async () => {
  const j = await fixture();
  const org = await one(
    pool,
    "insert into public.organisations(name,county) values('Reopening QA club','Dublin') returning id",
  );
  organisations.push(org.id);
  await pool.query(
    "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'owner'),($1,$3,'manager')",
    [org.id, f.people.requester.id, f.people.practitioner.id],
  );
  await pool.query("update public.jobs set organisation_id=$2 where id=$1", [
    j.id,
    org.id,
  ]);
  expect((await reopen(j, "practitioner")).status).toBe(200);
  const e = await event(j);
  expect(
    await fixturePublicationContext(pool, e, f.people.practitioner.id),
  ).not.toBeNull();
  await pool.query(
    "delete from public.memberships where organisation_id=$1 and user_id=$2",
    [org.id, f.people.practitioner.id],
  );
  expect((await reopen(j, "practitioner")).status).toBe(403);
  expect(
    await fixturePublicationContext(pool, e, f.people.practitioner.id),
  ).toBeNull();
  expect(
    await fixturePublicationContext(pool, e, f.people.requester.id),
  ).not.toBeNull();
  expect((await reopen(j, "requester")).status).toBe(409);
});
it("cannot revive a withdrawn linked replacement through ordinary reopening", async () => {
  const original = await paidRefundBooking(f),
    j = await fixture();
  await pool.query(
    "insert into private.replacement_requests(original_booking_id,job_id,initiator_id,request_key,input_hash,original_schedule_version,status) values($1,$2,$3,gen_random_uuid(),'synthetic-reopening',1,'withdrawn')",
    [original.b.id, j.id, f.people.requester.id],
  );
  expect((await api(`/jobs/${j.id}`)).data.can_reopen_fixture).toBe(false);
  expect((await reopen(j)).status).toBe(409);
  expect(await event(j)).toBeUndefined();
});
it("rechecks administrator authority under the command transaction rather than trusting an old auth snapshot", async () => {
  const j = await fixture();
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    await expect(
      transaction((db) => reopenFixture(db, j.id, f.people.admin, j.version)),
    ).rejects.toMatchObject({ status: 403 });
    expect(await event(j)).toBeUndefined();
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
