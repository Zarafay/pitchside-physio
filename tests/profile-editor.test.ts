import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one, rows } from "../apps/api/src/db.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { runtimePool } from "./helpers/runtime-pool.ts";
import { saveProfile } from "../apps/api/src/profile-editor.ts";
import { canReceive, processEvents } from "../apps/api/src/events.ts";
import { matching, profileSummary } from "../apps/api/src/domain.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import {
  profileDraft,
  profilePayload,
} from "../packages/contracts/src/profile.ts";
let f: RefundFixture, job: any;
const runtime = runtimePool();
async function call(body?: any, who = "practitioner", path = "/me") {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method: body === undefined ? "GET" : path === "/me" ? "PATCH" : "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + (f.people[who]?.token || ""),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
const current = async () => (await call()).data;
const payload = (me: any, changes: any = {}) => ({
  ...me,
  expected_user_id: me.id,
  expected_revision: me.profile_revision,
  ...changes,
});
const notices = () =>
  rows(
    pool,
    "select * from private.outbox where event_type='profile.updated' and resource_id=$1 order by created_at,id",
    [f.people.practitioner.id],
  );
beforeAll(() => waitForSharedIPBudget({ api: 120, auth: 12, mfa: 5 }), 65000);
beforeAll(async () => {
  f = await createRefundFixture();
  await pool.query(
    "update public.profiles set profession='Physiotherapist',sports=array['Rugby'] where id=$1",
    [f.people.practitioner.id],
  );
  for (const kind of ["qualification", "insurance"])
    await pool.query(
      "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,$2,'Synthetic profile evidence','approved','2036-01-01')",
      [f.people.practitioner.id, kind],
    );
  job = await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,arrival_at,ends_at,status) values($1,$1,'Profile preference QA','Rugby','Dublin','Synthetic venue',now()+interval '120 days',now()+interval '120 days',now()+interval '120 days 2 hours','open') returning *`,
    [f.people.requester.id],
  );
  f.jobs.push(job.id);
});
afterAll(async () => {
  if (f) await cleanupRefundFixture(f);
  await runtime.end();
  await pool.end();
}, 30000);

it("saves authorised fields through the runtime API, normalises choices and cannot assign account authority", async () => {
  const before = await current(),
    result = await call(
      payload(before, {
        full_name: "  Profile QA practitioner  ",
        bio: "PRIVATE_PROFILE_SENTINEL",
        experience_years: 7,
        preferred_counties: ["Wicklow", "Dublin", "Dublin"],
        minimum_fee: 18050,
        is_admin: true,
        verification_status: "suspended",
        email: "wrong@example.test",
      }),
    );
  expect(result.status).toBe(200);
  const saved = await current();
  expect(saved).toMatchObject({
    full_name: "Profile QA practitioner",
    experience_years: 7,
    preferred_counties: ["Dublin", "Wicklow"],
    minimum_fee: 18050,
    is_admin: false,
    verification_status: "verified",
    email: before.email,
    profile_revision: before.profile_revision + 1,
  });
  expect((await call(undefined, "requester")).data.minimum_fee).toBe(0);
  const [event] = await notices();
  expect(event.recipient_ids).toEqual([before.id]);
  expect(event.metadata).toEqual({});
  const captured = await waitForNotificationCapture(event.id, before.id);
  const mail = await fetch(
    "http://127.0.0.1:55424/api/v1/message/" + captured.captureId,
  ).then((r) => r.json());
  expect(mail.Subject).toBe("Your profile was updated");
  expect(captured.delivery.body).not.toContain("PRIVATE_PROFILE_SENTINEL");
  expect(captured.delivery.href).toBe("/profile");
  const audit = await one(
    pool,
    "select detail from private.audit where event='profile.updated' and resource_id=$1 order by created_at desc limit 1",
    [before.id],
  );
  expect(JSON.stringify(audit)).not.toContain("PRIVATE_PROFILE_SENTINEL");
}, 20000);

it("rejects unauthenticated and switched-account writes, and validates fees without partial changes", async () => {
  const before = await current();
  expect((await call(payload(before), "guest")).status).toBe(401);
  expect((await call(payload(before), "requester")).status).toBe(409);
  for (const fee of [-1, 1.5, 10000001, "18000", null])
    expect(
      (
        await call(
          payload(before, { minimum_fee: fee, bio: "SHOULD_NOT_SAVE" }),
        )
      ).status,
    ).toBe(400);
  expect((await call(payload(before, { full_name: "  " }))).status).toBe(400);
  expect((await current()).profile_revision).toBe(before.profile_revision);
  expect((await current()).bio).toBe(before.bio);
});

it("rejects stale concurrent writes, preserves fees for older clients and makes unchanged saves silent", async () => {
  const before = await current();
  const outcomes = await Promise.all([
    call(payload(before, { bio: "Concurrent draft A" })),
    call(payload(before, { bio: "Concurrent draft B" })),
  ]);
  expect(outcomes.map((r) => r.status).sort()).toEqual([200, 409]);
  const saved = await current(),
    count = (await notices()).length;
  expect((await call(payload(saved))).data.unchanged).toBe(true);
  expect((await notices()).length).toBe(count);
  const { minimum_fee, expected_revision, expected_user_id, ...legacy } =
    payload(saved);
  expect(
    (await call({ ...legacy, bio: "Old client profile edit" })).status,
  ).toBe(200);
  expect((await current()).minimum_fee).toBe(minimum_fee);
  expect(
    (await call({ ...legacy, minimum_fee: 0, bio: "Legacy echoed old fee" }))
      .status,
  ).toBe(200);
  expect((await current()).minimum_fee).toBe(minimum_fee);
});

it("applies county choices to new and delayed discovery, while minimum fee remains an independent quote guide", async () => {
  let me = await current();
  expect(await matching(pool, job, me.id)).toEqual([me.id]);
  const event = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,processed_at) values('job.match_found','job',$1,$2,$3,now()) returning id",
    [job.id, job.owner_id, [me.id]],
  );
  const delivery = {
    ...me,
    user_id: me.id,
    event_id: event.id,
    category: "DISCOVERY",
  };
  expect(await canReceive(pool, delivery)).toBe(true);
  expect(
    (
      await call(
        payload(me, { preferred_counties: ["Cork"], minimum_fee: 60000 }),
      )
    ).status,
  ).toBe(200);
  expect(await matching(pool, job, me.id)).toEqual([]);
  expect(await canReceive(pool, delivery)).toBe(false);
  me = await current();
  expect((await call(payload(me, { preferred_counties: [] }))).status).toBe(
    200,
  );
  expect(await matching(pool, job, me.id)).toEqual([me.id]);
  expect(
    (await call({ amount: 5000 }, "practitioner", `/jobs/${job.id}/quotes`))
      .status,
  ).toBe(201);
});

it("keeps preferences in the owner export and out of anonymous and revealed marketplace profiles", async () => {
  const id = f.people.practitioner.id;
  for (const full of [false, true]) {
    const p = await profileSummary(pool, id, full);
    expect(p).not.toHaveProperty("minimum_fee");
    expect(p).not.toHaveProperty("preferred_counties");
  }
  const archive = JSON.parse((await buildAccountExport(runtime, id)).payload);
  expect(archive.sections.profile[0].minimum_fee).toBe(60000);
});

it("rolls back the profile revision and audit if its email event cannot persist", async () => {
  const before = await current(),
    c = await runtime.connect();
  try {
    await c.query("begin");
    const db = {
      query: async (sql: any, values?: any) => {
        if (String(sql).startsWith("insert into private.outbox"))
          throw Error("Synthetic outbox failure");
        return c.query(sql, values);
      },
    } as any;
    await expect(
      saveProfile(db, before.id, payload(before, { bio: "ROLLBACK_SENTINEL" })),
    ).rejects.toThrow("Synthetic outbox failure");
    await c.query("rollback");
  } finally {
    await c.query("rollback");
    c.release();
  }
  expect((await current()).profile_revision).toBe(before.profile_revision);
  expect((await current()).bio).toBe(before.bio);
});

it("never fans out a forged profile receipt to another account, including administrators", async () => {
  const event = await one(
    pool,
    "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids) values('profile.updated','profile',$1,$1,$2) returning id",
    [f.people.practitioner.id, [f.people.admin.id, f.people.requester.id]],
  );
  await processEvents();
  expect(
    await rows(pool, "select id from public.notifications where event_id=$1", [
      event.id,
    ]),
  ).toEqual([]);
  for (const who of ["admin", "requester"])
    expect(
      await canReceive(pool, {
        ...f.people[who],
        user_id: f.people[who].id,
        event_id: event.id,
        category: "SERVICE",
      }),
    ).toBe(false);
});

it("uses identical cent conversion on both clients and rejects invalid or partial fee input", () => {
  const me = {
    ...f.people.practitioner,
    minimum_fee: 18050,
    profile_revision: 2,
  };
  const draft = profileDraft(me);
  expect(profilePayload(draft, me.id, 2).minimum_fee).toBe(18050);
  expect(
    profilePayload({ ...draft, minimum_fee: "" }, me.id, 2).minimum_fee,
  ).toBe(0);
  for (const fee of ["-1", "1.234", "1e3", "1,50", "100000.01"])
    expect(() =>
      profilePayload({ ...draft, minimum_fee: fee }, me.id, 2),
    ).toThrow();
});
