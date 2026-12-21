import { beforeAll, afterAll, it, expect } from "vitest";
import { pool, one } from "../apps/api/src/db.ts";
import { profileSummary } from "../apps/api/src/domain.ts";
import { recognitionBadges } from "../apps/api/src/recognition.ts";
import {
  createRefundFixture,
  cleanupRefundFixture,
  paidRefundBooking,
  type RefundFixture,
} from "./helpers/refund-fixture.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
let f: RefundFixture,
  booking: any,
  job: any,
  ongoing: string,
  badge: string,
  award: string;
let expected: { name: string; description: string }[];
async function get(path: string, who = "requester") {
  const r = await fetch(`http://127.0.0.1:4100/api/v1/${path}`, {
    headers: who ? { Authorization: `Bearer ${f.people[who].token}` } : {},
  });
  return {
    status: r.status,
    data: await r.json(),
    cache: r.headers.get("cache-control"),
  };
}
beforeAll(async () => {
  await waitForSharedIPBudget({ api: 80, auth: 4, mfa: 3 });
  f = await createRefundFixture();
  ({ b: booking, j: job } = await paidRefundBooking(f));
  ongoing = (await one(
    pool,
    `insert into public.jobs(owner_id,payer_id,title,sport,county,venue,starts_at,ends_at,arrival_at,cover_type)
    values($1,$1,'Recognition visibility QA','Rugby','Dublin','Synthetic ground',now()+interval '60 days',now()+interval '60 days 2 hours',now()+interval '60 days','seasonal') returning id`,
    [f.people.requester.id],
  ))!.id;
  f.jobs.push(ongoing);
  await pool.query(
    "insert into public.applications(job_id,practitioner_id,rates,availability) values($1,$2,'Agreed privately','Weekends')",
    [ongoing, f.people.practitioner.id],
  );
  expected = [
    {
      name: `Recognition QA ${f.tag}`,
      description:
        "Synthetic community contribution, separate from credentials.",
    },
  ];
  badge = (await one(
    pool,
    "insert into private.marketplace_badges(name,description,audience) values($1,$2,'practitioner') returning id",
    [expected[0].name, expected[0].description],
  ))!.id;
  award = (await one(
    pool,
    "insert into private.badge_awards(badge_id,user_id,reason,actor_id) values($1,$2,'Private staff reason must remain private',$3) returning id",
    [badge, f.people.practitioner.id, f.people.admin.id],
  ))!.id;
}, 65000);
afterAll(async () => {
  if (badge) {
    await pool.query("delete from private.badge_awards where badge_id=$1", [
      badge,
    ]);
    await pool.query("delete from private.marketplace_badges where id=$1", [
      badge,
    ]);
  }
  if (f) await cleanupRefundFixture(f);
}, 65000);
it("returns only safe recognition fields for self and an authorised revealed booking", async () => {
  const own = await get("me/badges", "practitioner");
  const full = await get(`bookings/${booking.id}`);
  expect(own.status).toBe(200);
  expect(own.cache).toBe("no-store");
  expect(own.data).toEqual(expected);
  expect(full.status).toBe(200);
  expect(full.cache).toBe("no-store");
  expect(full.data.practitioner.recognition).toEqual(expected);
  expect(full.data.practitioner.badges).toEqual([]);
  expect(JSON.stringify(full.data.practitioner)).not.toContain(
    "Private staff reason",
  );
});
it("never adds recognition to anonymous quote summaries or unrevealed bookings", async () => {
  expect(
    await profileSummary(pool, f.people.practitioner.id),
  ).not.toHaveProperty("recognition");
  const quotes = await get(`jobs/${job.id}/quotes`);
  expect(quotes.status).toBe(200);
  expect(quotes.data).toHaveLength(1);
  expect(quotes.data[0]).not.toHaveProperty("recognition");
  expect(JSON.stringify(quotes.data)).not.toContain(expected[0].name);
  await pool.query(
    "update public.bookings set identity_revealed_at=null where id=$1",
    [booking.id],
  );
  try {
    const hidden = await get(`bookings/${booking.id}`);
    expect(hidden.status).toBe(200);
    expect(hidden.data.practitioner).toEqual({
      name: "Identity available after payment",
    });
    expect(JSON.stringify(hidden.data)).not.toContain(expected[0].name);
  } finally {
    await pool.query(
      "update public.bookings set identity_revealed_at=now() where id=$1",
      [booking.id],
    );
  }
});
it("shows recognition to the ongoing advertiser and denies other applicants or guests", async () => {
  const result = await get(`jobs/${ongoing}/applications`);
  expect(result.status).toBe(200);
  expect(result.cache).toBe("no-store");
  expect(result.data[0].profile.recognition).toEqual(expected);
  expect(
    (await get(`jobs/${ongoing}/applications`, "practitioner")).status,
  ).toBe(403);
  expect((await get(`jobs/${ongoing}/applications`, "")).status).toBe(401);
  expect((await get(`bookings/${booking.id}`, "")).status).toBe(401);
});
it("denies an authenticated unrelated account access to the recognised profile", async () => {
  await pool.query("update public.profiles set is_admin=false where id=$1", [
    f.people.admin.id,
  ]);
  try {
    expect((await get(`bookings/${booking.id}`, "admin")).status).toBe(403);
    expect((await get(`jobs/${ongoing}/applications`, "admin")).status).toBe(
      403,
    );
    expect((await get("me/badges", "admin")).data).toEqual([]);
  } finally {
    await pool.query("update public.profiles set is_admin=true where id=$1", [
      f.people.admin.id,
    ]);
  }
});
it.each([
  [
    "revocation",
    "update private.badge_awards set revoked_at=now() where id=$1",
    "update private.badge_awards set revoked_at=null where id=$1",
    "award",
  ],
  [
    "staff block",
    "update private.badge_awards set blocked_by_admin=true where id=$1",
    "update private.badge_awards set blocked_by_admin=false where id=$1",
    "award",
  ],
  [
    "inactive definition",
    "update private.marketplace_badges set active=false where id=$1",
    "update private.marketplace_badges set active=true where id=$1",
    "badge",
  ],
  [
    "audience mismatch",
    "update private.marketplace_badges set audience='organiser' where id=$1",
    "update private.marketplace_badges set audience='practitioner' where id=$1",
    "badge",
  ],
  [
    "suspended recipient",
    "update public.profiles set verification_status='suspended' where id=$1",
    "update public.profiles set verification_status='verified' where id=$1",
    "user",
  ],
  [
    "closing account",
    "update public.profiles set account_state='closing' where id=$1",
    "update public.profiles set account_state='active' where id=$1",
    "user",
  ],
])(
  "hides %s on the next authorised fetch",
  async (_label, change, restore, target) => {
    const id =
      target === "award"
        ? award
        : target === "badge"
          ? badge
          : f.people.practitioner.id;
    await pool.query(change, [id]);
    try {
      expect(await recognitionBadges(pool, f.people.practitioner.id)).toEqual(
        [],
      );
      const b = await get(`bookings/${booking.id}`);
      expect(b.status).toBe(200);
      expect(b.data.practitioner.recognition).toEqual([]);
      const applicants = await get(`jobs/${ongoing}/applications`);
      expect(applicants.status).toBe(200);
      expect(applicants.data[0].profile.recognition).toEqual([]);
    } finally {
      await pool.query(restore, [id]);
    }
    expect(
      (await get(`bookings/${booking.id}`)).data.practitioner.recognition,
    ).toEqual(expected);
  },
);
it("rechecks current recipient role and accepts all-audience recognition", async () => {
  await pool.query(
    "update public.profiles set is_practitioner=false where id=$1",
    [f.people.practitioner.id],
  );
  try {
    expect(await recognitionBadges(pool, f.people.practitioner.id)).toEqual([]);
    await pool.query(
      "update private.marketplace_badges set audience='all' where id=$1",
      [badge],
    );
    expect(await recognitionBadges(pool, f.people.practitioner.id)).toEqual(
      expected,
    );
    await pool.query(
      "update private.marketplace_badges set audience='organiser' where id=$1",
      [badge],
    );
    expect(await recognitionBadges(pool, f.people.practitioner.id)).toEqual(
      expected,
    );
  } finally {
    await pool.query(
      "update public.profiles set is_practitioner=true where id=$1",
      [f.people.practitioner.id],
    );
    await pool.query(
      "update private.marketplace_badges set audience='practitioner' where id=$1",
      [badge],
    );
  }
});
