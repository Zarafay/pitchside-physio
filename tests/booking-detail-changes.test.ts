import { localDemoPassword } from "../scripts/lib/local-demo.ts";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { pool, one, rows, transaction, type DB } from "../apps/api/src/db.ts";
import { authAdmin, createAuthClient } from "../apps/api/src/auth.ts";
import {
  createProposal,
  expireReschedules,
  rescheduleContext,
} from "../apps/api/src/reschedule-lifecycle.ts";
import {
  processEvents,
  deliverEmails,
  deliverClaimedEmail,
} from "../apps/api/src/events.ts";
import { findLocalCapture } from "../apps/api/src/email-evidence.ts";
import { deleteLocalCaptures } from "./helpers/local-captures.ts";
import { waitForSharedIPBudget } from "../scripts/test-budget.ts";
import { waitForNotificationCapture } from "./helpers/notification-capture.ts";
import { canReceive } from "../apps/api/src/events.ts";
import { buildAccountExport } from "../apps/api/src/account-export.ts";
import {
  createDetailProposal,
  respondDetailProposal,
  expireDetailChanges,
  bookingDetailsView,
  bookingDetailNoticeContext,
  detailProposalInput,
} from "../apps/api/src/booking-detail-changes.ts";
const people: Record<string, any> = {},
  users: string[] = [],
  jobs: string[] = [],
  bookings: string[] = [],
  org = randomUUID();
let slot = 300;
async function call(path: string, who = "poster", method = "GET", body?: any) {
  const r = await fetch("http://127.0.0.1:4100/api/v1" + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(people[who] ? { Authorization: `Bearer ${people[who].token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
async function fixture(db: DB = pool, hours?: number) {
  const h = hours ?? ++slot * 24,
    j = (await one(
      db,
      `insert into public.jobs(owner_id,payer_id,organisation_id,title,sport,county,venue,starts_at,ends_at,arrival_at,status,contact_name,contact_phone)
 values($1,$2,$3,'Detail change QA fixture','Rugby','Dublin','Private ground',now()+($4*interval '1 hour')+interval '30 minutes',now()+($4*interval '1 hour')+interval '2 hours',now()+($4*interval '1 hour'),'filled','PRIVATE CONTACT','PRIVATE PHONE') returning *`,
      [people.poster.id, people.finance.id, org, h],
    ))!;
  const q = (await one(
    db,
    "insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,status,job_version) values($1,$2,16000,'Practitioner QA','accepted',1) returning id",
    [j.id, people.practitioner.id],
  ))!;
  const b = (await one(
    db,
    "insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,status,payment_status,fee,starts_at,ends_at,identity_revealed_at) select $1,$2,$3,$4,$5,'confirmed','paid',16000,arrival_at,ends_at,now() from public.jobs where id=$1 returning *",
    [j.id, q.id, people.poster.id, people.practitioner.id, people.finance.id],
  ))!;
  if (db === pool) {
    jobs.push(j.id);
    bookings.push(b.id);
  }
  return { ...b, organisation_id: org, job: j };
}
function proposed(b: any, hours = 6) {
  return {
    starts_at: new Date(
      +new Date(b.job.starts_at) + hours * 3600000,
    ).toISOString(),
    ends_at: new Date(+new Date(b.job.ends_at) + hours * 3600000).toISOString(),
  };
}
async function ask(b: any, who = "poster") {
  return call(`/bookings/${b.id}/reschedule`, who, "POST", proposed(b));
}
async function reply(r: any, accept = true, who = "practitioner") {
  return call(`/reschedules/${r.id}/respond`, who, "POST", { accept });
}
async function proposal(db: DB, b: any, values = proposed(b)) {
  return createProposal(db, b, people.poster, values.starts_at, values.ends_at);
}
async function local(fn: (db: DB, b: any) => Promise<void>, hours?: number) {
  const db = await pool.connect();
  await db.query("begin");
  try {
    await fn(db, await fixture(db, hours));
  } finally {
    await db.query("rollback");
    db.release();
  }
}
async function past(db: DB, id: string) {
  await db.query(
    "update public.reschedule_requests set expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [id],
  );
}
async function event(db: DB, id: string, type: string) {
  return (await one(
    db,
    "select * from private.outbox where resource_id=$1 and event_type=$2 order by created_at desc,id desc limit 1",
    [id, type],
  ))!;
}
beforeAll(() => waitForSharedIPBudget({ api: 180, auth: 12, mfa: 5 }), 65000);
beforeAll(async () => {
  for (const name of ["poster", "owner", "finance", "practitioner", "other"]) {
    const email = `detail-change-${name}-${randomUUID()}@example.test`,
      password = localDemoPassword(),
      a = await authAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
      });
    expect(a.error).toBeNull();
    const id = a.data.user!.id;
    users.push(id);
    await pool.query(
      "insert into public.profiles(id,email,full_name,is_practitioner,profession,verification_status) values($1,$2,$3,$4,$5,'verified')",
      [
        id,
        email,
        `Detail change QA ${name}`,
        name === "practitioner",
        name === "practitioner" ? "Physiotherapist" : "Club organiser",
      ],
    );
    const l = await createAuthClient().auth.signInWithPassword({
      email,
      password,
    });
    expect(l.error).toBeNull();
    people[name] = {
      ...(await one(pool, "select * from public.profiles where id=$1", [id])),
      token: l.data.session!.access_token,
    };
  }
  await pool.query(
    "insert into public.organisations(id,name,county) values($1,'Detail change QA club','Dublin')",
    [org],
  );
  for (const [name, role] of [
    ["poster", "manager"],
    ["owner", "owner"],
    ["finance", "finance"],
  ])
    await pool.query(
      "insert into public.memberships(organisation_id,user_id,role) values($1,$2,$3)",
      [org, people[name].id, role],
    );
  await pool.query(
    "insert into public.credentials(user_id,kind,label,status,expires_at) values($1,'qualification','QA qualification','approved','2035-01-01'),($1,'insurance','QA insurance','approved','2035-01-01')",
    [people.practitioner.id],
  );
}, 30000);

async function detailInput(db: DB, b: any, patch: any = {}) {
  const j = await one(
    db,
    "select version,private.booking_detail_snapshot(id) details from public.jobs where id=$1",
    [b.job_id],
  );
  return {
    command_id: randomUUID(),
    base_job_version: j.version,
    proposed: {
      ...j.details,
      description: "Bring cover equipment for the full fixture.",
      venue: "New training ground",
      ...patch,
    },
  };
}
async function changedEvent(db: DB, id: string, type: string) {
  return one(
    db,
    "select * from private.outbox where resource_id=$1 and event_type=$2",
    [id, type],
  );
}
describe("agreed booking detail changes", () => {
  it("protects original and replacement bookings from independent detail or time edits", () =>
    local(async (db, b) => {
      const pending = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      const replacement = await fixture(db);
      await db.query(
        "insert into private.replacement_requests(original_booking_id,job_id,initiator_id,request_key,input_hash,original_schedule_version) values($1,$2,$3,$4,'local-qa',1)",
        [b.id, replacement.job_id, people.poster.id, randomUUID()],
      );
      for (const linked of [b, replacement]) {
        await expect(
          createDetailProposal(
            db,
            linked,
            people.poster,
            await detailInput(db, linked),
          ),
        ).rejects.toThrow("replacement cover");
        await expect(proposal(db, linked)).rejects.toThrow("replacement cover");
      }
      await expireDetailChanges(db);
      expect(
        await one(
          db,
          "select status,expiry_reason from private.booking_detail_changes where id=$1",
          [pending.id],
        ),
      ).toEqual({ status: "expired", expiry_reason: "booking_changed" });
    }));
  it("includes minimized agreement receipts in own export without other contacts or proposed content", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      const archive = await buildAccountExport(db, people.practitioner.id);
      const content = JSON.parse(archive.payload);
      expect(content.sections.booking_detail_agreements).toHaveLength(1);
      expect(content.sections.booking_detail_agreements[0].id).toBe(r.id);
      expect(
        JSON.stringify(content.sections.booking_detail_agreements),
      ).not.toMatch(/PRIVATE|New training ground|contact_phone|proposed":/);
    }));
  it.each(["pending", "accepted", "declined", "withdrawn", "expired"])(
    "delivers the %s phase to each current booking participant through local email",
    async (status) => {
      const b = await fixture();
      const proposed = await call(
        `/bookings/${b.id}/detail-proposals`,
        "poster",
        "POST",
        await detailInput(pool, b),
      );
      expect(proposed.status).toBe(200);
      const id = proposed.data.id;
      if (status === "expired") {
        await pool.query(
          "update public.bookings set status='cancelled' where id=$1",
          [b.id],
        );
        await transaction((db) => expireDetailChanges(db));
      } else if (status !== "pending") {
        const action =
          status === "accepted"
            ? "accept"
            : status === "declined"
              ? "decline"
              : "withdraw";
        expect(
          (
            await call(
              `/bookings/${b.id}/detail-proposals/${id}/respond`,
              status === "withdrawn" ? "poster" : "practitioner",
              "POST",
              { action },
            )
          ).status,
        ).toBe(200);
      }
      const type =
        status === "pending"
          ? "booking.details_proposed"
          : status === "accepted"
            ? "booking.details_changed"
            : `booking.details_${status}`;
      const e = await changedEvent(pool, id, type);
      for (const who of ["poster", "owner", "finance", "practitioner"]) {
        const captured = await waitForNotificationCapture(e.id, people[who].id);
        expect(captured.delivery.href).toBe(`/bookings/${b.id}`);
        expect(captured.delivery.body).not.toMatch(
          /PRIVATE|New training ground/,
        );
      }
    },
  );
  it("expires at original arrival and publishes only one expiry receipt", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      expect(new Date(r.expires_at!)).toEqual(b.starts_at);
      await db.query("select pg_sleep(1.2)");
      expect(
        await respondDetailProposal(db, b, people.practitioner, r.id, "accept"),
      ).toEqual({ expired: true });
      await expireDetailChanges(db);
      expect(
        Number(
          (
            await one(
              db,
              "select count(*) n from private.outbox where resource_id=$1 and event_type='booking.details_expired'",
              [r.id],
            )
          ).n,
        ),
      ).toBe(1);
      expect(
        (
          await one(
            db,
            "select expiry_reason from private.booking_detail_changes where id=$1",
            [r.id],
          )
        ).expiry_reason,
      ).toBe("deadline");
    }, 0.0003));
  it("serializes concurrent creation and response commands on the booking lock", async () => {
    const b = await fixture(),
      input = await detailInput(pool, b),
      path = `/bookings/${b.id}/detail-proposals`;
    const created = await Promise.all([
      call(path, "poster", "POST", input),
      call(path, "poster", "POST", input),
    ]);
    expect(created.map((x) => x.status)).toEqual([200, 200]);
    expect(created[0].data.id).toBe(created[1].data.id);
    const responded = await Promise.all([
      call(`${path}/${created[0].data.id}/respond`, "practitioner", "POST", {
        action: "accept",
      }),
      call(`${path}/${created[0].data.id}/respond`, "practitioner", "POST", {
        action: "decline",
      }),
    ]);
    expect(responded.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(
      Number(
        (
          await one(
            pool,
            "select count(*) n from private.outbox where resource_id=$1",
            [created[0].data.id],
          )
        ).n,
      ),
    ).toBe(2);
  });
  it("delivers local email, protects direct Supabase reads and revokes inbox/push/email access", async () => {
    const b = await fixture(),
      proposed = await call(
        `/bookings/${b.id}/detail-proposals`,
        "poster",
        "POST",
        await detailInput(pool, b),
      );
    expect(proposed.status).toBe(200);
    const e = await changedEvent(
      pool,
      proposed.data.id,
      "booking.details_proposed",
    );
    const capture = await waitForNotificationCapture(e.id, people.poster.id);
    expect(capture.delivery.body).not.toContain("PRIVATE");
    expect(capture.delivery.href).toBe(`/bookings/${b.id}`);
    const d = {
      ...capture.delivery,
      event_id: e.id,
      user_id: people.poster.id,
      email: people.poster.email,
    };
    const direct = async () => {
      const r = await fetch(
        `${process.env.SUPABASE_URL}/rest/v1/notifications?id=eq.${d.notification_id}&select=id`,
        {
          headers: {
            apikey: process.env.SUPABASE_ANON_KEY!,
            Authorization: `Bearer ${people.poster.token}`,
          },
        },
      );
      expect(r.status).toBe(200);
      return r.json();
    };
    expect(await direct()).toHaveLength(1);
    expect(await canReceive(pool, d, "push")).toBe(true);
    await pool.query(
      "delete from public.memberships where organisation_id=$1 and user_id=$2",
      [org, people.poster.id],
    );
    try {
      expect(await direct()).toHaveLength(0);
      expect(await canReceive(pool, d)).toBe(false);
      expect(await canReceive(pool, d, "push")).toBe(false);
      const notifications = await call("/notifications", "poster");
      expect(JSON.stringify(notifications.data)).not.toContain(
        d.notification_id,
      );
    } finally {
      await pool.query(
        "insert into public.memberships(organisation_id,user_id,role) values($1,$2,'manager')",
        [org, people.poster.id],
      );
    }
  });
  it("retains original arrangements, private snapshots and a bounded response deadline", () =>
    local(async (db, b) => {
      const input = await detailInput(db, b),
        r = await createDetailProposal(db, b, people.poster, input);
      const saved = await one(
        db,
        "select * from private.booking_detail_changes where id=$1",
        [r.id],
      );
      expect(saved.original.venue).toBe("Private ground");
      expect(saved.proposed.venue).toBe("New training ground");
      expect(+saved.expires_at - +saved.created_at).toBeLessThanOrEqual(
        86400000,
      );
      expect(
        (await one(db, "select venue from public.jobs where id=$1", [b.job_id]))
          .venue,
      ).toBe("Private ground");
      const e = await changedEvent(db, r.id, "booking.details_proposed");
      expect(e.recipient_ids.sort()).toEqual(
        [
          people.poster.id,
          people.owner.id,
          people.finance.id,
          people.practitioner.id,
        ].sort(),
      );
      expect(JSON.stringify(e)).not.toContain("PRIVATE PHONE");
    }));
  it("accepts only the other party, atomically updates the job and preserves price/time", () =>
    local(async (db, b) => {
      await db.query(
        "update public.jobs set venue_latitude=53.35,venue_longitude=-6.26 where id=$1",
        [b.job_id],
      );
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      await expect(
        respondDetailProposal(db, b, people.poster, r.id, "accept"),
      ).rejects.toThrow("other booking party");
      expect(
        await respondDetailProposal(db, b, people.practitioner, r.id, "accept"),
      ).toEqual({ ok: true });
      const j = await one(db, "select * from public.jobs where id=$1", [
        b.job_id,
      ]);
      expect(j.venue_latitude).toBeNull();
      expect(j.venue_longitude).toBeNull();
      expect(j.venue).toBe("New training ground");
      expect(j.version).toBe(2);
      const after = await one(db, "select * from public.bookings where id=$1", [
        b.id,
      ]);
      expect(after.fee).toBe(b.fee);
      expect(after.starts_at).toEqual(b.starts_at);
      expect(after.schedule_version).toBe(b.schedule_version);
      expect(
        await changedEvent(db, r.id, "booking.details_changed"),
      ).toBeTruthy();
    }));
  it("replays an identical lost-response command without duplicating proposals or events", () =>
    local(async (db, b) => {
      const input = await detailInput(db, b),
        a = await createDetailProposal(db, b, people.poster, input);
      const retry = await createDetailProposal(db, b, people.poster, input);
      expect(retry.id).toBe(a.id);
      expect(retry.replayed).toBe(true);
      await expect(
        createDetailProposal(db, b, people.poster, {
          ...input,
          proposed: { ...input.proposed, venue: "Another ground" },
        }),
      ).rejects.toThrow("different details");
      await respondDetailProposal(db, b, people.practitioner, a.id, "accept");
      expect(
        await respondDetailProposal(db, b, people.practitioner, a.id, "accept"),
      ).toMatchObject({ replayed: true });
      expect(
        Number(
          (
            await one(
              db,
              "select count(*) n from private.outbox where resource_id=$1",
              [a.id],
            )
          ).n,
        ),
      ).toBe(2);
    }));
  it.each(["decline", "withdraw"] as const)(
    "%s leaves current details unchanged",
    (action) =>
      local(async (db, b) => {
        const r = await createDetailProposal(
          db,
          b,
          people.poster,
          await detailInput(db, b),
        );
        await respondDetailProposal(
          db,
          b,
          people[action === "withdraw" ? "poster" : "practitioner"],
          r.id,
          action,
        );
        expect(
          (
            await one(db, "select venue from public.jobs where id=$1", [
              b.job_id,
            ])
          ).venue,
        ).toBe("Private ground");
        expect(
          await changedEvent(
            db,
            r.id,
            action === "decline"
              ? "booking.details_declined"
              : "booking.details_withdrawn",
          ),
        ).toBeTruthy();
      }),
  );
  it("lets the practitioner propose and original requester accept", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.practitioner,
        await detailInput(db, b),
      );
      await respondDetailProposal(db, b, people.poster, r.id, "accept");
      expect(
        (
          await one(
            db,
            "select status from private.booking_detail_changes where id=$1",
            [r.id],
          )
        ).status,
      ).toBe("accepted");
    }));
  it.each(["owner", "finance", "other"])(
    "does not give %s consent authority",
    (who) =>
      local(async (db, b) => {
        await expect(
          createDetailProposal(db, b, people[who], await detailInput(db, b)),
        ).rejects.toThrow("original requester");
      }),
  );
  it("rejects stale and unchanged proposals, financial fields and unbounded duties", () =>
    local(async (db, b) => {
      const input = await detailInput(db, b);
      await expect(
        createDetailProposal(db, b, people.poster, {
          ...input,
          base_job_version: 999,
        }),
      ).rejects.toThrow("Reload");
      const original = (
        await one(db, "select private.booking_detail_snapshot($1) v", [
          b.job_id,
        ])
      ).v;
      original.description = "Existing complete cover description";
      await db.query("update public.jobs set description=$2 where id=$1", [
        b.job_id,
        original.description,
      ]);
      await expect(
        createDetailProposal(db, b, people.poster, {
          ...input,
          proposed: original,
        }),
      ).rejects.toThrow("at least one");
      expect(
        detailProposalInput.safeParse({
          ...input,
          proposed: { ...input.proposed, fee: 1 },
        }).success,
      ).toBe(false);
      expect(
        detailProposalInput.safeParse({
          ...input,
          proposed: { ...input.proposed, duties: Array(21).fill("Duty") },
        }).success,
      ).toBe(false);
    }));
  it("expires after a job version changes and never applies stale details", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      await db.query("update public.jobs set version=version+1 where id=$1", [
        b.job_id,
      ]);
      expect(
        await respondDetailProposal(db, b, people.practitioner, r.id, "accept"),
      ).toEqual({ expired: true });
      expect(
        (
          await one(
            db,
            "select expiry_reason from private.booking_detail_changes where id=$1",
            [r.id],
          )
        ).expiry_reason,
      ).toBe("booking_changed");
    }));
  it("expires on revoked original requester membership and hides former-manager history", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      await db.query(
        "delete from public.memberships where organisation_id=$1 and user_id=$2",
        [org, people.poster.id],
      );
      expect(await bookingDetailsView(db, b, people.poster)).toBeNull();
      await expireDetailChanges(db);
      expect(
        await one(
          db,
          "select status,expiry_reason from private.booking_detail_changes where id=$1",
          [r.id],
        ),
      ).toEqual({ status: "expired", expiry_reason: "authority_changed" });
      expect(
        await bookingDetailNoticeContext(
          db,
          await changedEvent(db, r.id, "booking.details_expired"),
          people.poster.id,
        ),
      ).toBeNull();
    }));
  it("blocks suspended counterpart consent and expires cancelled bookings", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      await db.query(
        "update public.profiles set verification_status='suspended' where id=$1",
        [people.practitioner.id],
      );
      await expect(
        respondDetailProposal(db, b, people.practitioner, r.id, "accept"),
      ).rejects.toThrow("active accounts");
      await db.query(
        "update public.profiles set verification_status='verified' where id=$1",
        [people.practitioner.id],
      );
      await db.query(
        "update public.bookings set status='cancelled' where id=$1",
        [b.id],
      );
      await expireDetailChanges(db);
      expect(
        (
          await one(
            db,
            "select status from private.booking_detail_changes where id=$1",
            [r.id],
          )
        ).status,
      ).toBe("expired");
    }));
  it("rechecks practitioner eligibility for a changed required profession", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b, { profession: "Athletic therapist" }),
      );
      await expect(
        respondDetailProposal(db, b, people.practitioner, r.id, "accept"),
      ).rejects.toThrow("not eligible");
      expect(
        (
          await one(db, "select profession from public.jobs where id=$1", [
            b.job_id,
          ])
        ).profession,
      ).toBe("Physiotherapist");
    }));
  it("serializes time and detail proposals in both directions", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      await expect(proposal(db, b)).rejects.toThrow("details change");
      await respondDetailProposal(db, b, people.poster, r.id, "withdraw");
      await proposal(db, b);
      await expect(
        createDetailProposal(db, b, people.poster, await detailInput(db, b)),
      ).rejects.toThrow("time change");
    }));
  it("suppresses obsolete proposal dispatch and keeps generic accepted history", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      const proposed = await changedEvent(db, r.id, "booking.details_proposed");
      expect(
        await bookingDetailNoticeContext(db, proposed, people.practitioner.id),
      ).toMatchObject({ href: `/bookings/${b.id}` });
      expect(
        await bookingDetailNoticeContext(db, proposed, people.other.id),
      ).toBeNull();
      await respondDetailProposal(db, b, people.practitioner, r.id, "accept");
      expect(
        await bookingDetailNoticeContext(db, proposed, people.practitioner.id),
      ).toBeNull();
      const context = await bookingDetailNoticeContext(
        db,
        await changedEvent(db, r.id, "booking.details_changed"),
        people.finance.id,
      );
      expect(context!.body).toContain("Both booking parties agreed");
      expect(context!.body).not.toContain("PRIVATE CONTACT");
      expect(context!.body).not.toContain("New training ground");
    }));
  it("prevents runtime history edits and browser access", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      expect(
        (
          await one(
            db,
            "select has_table_privilege('authenticated','private.booking_detail_changes','SELECT') allowed",
          )
        ).allowed,
      ).toBe(false);
      expect(
        (
          await one(
            db,
            "select has_table_privilege('pitchside_api','private.booking_detail_changes','DELETE') allowed",
          )
        ).allowed,
      ).toBe(false);
      await db.query("savepoint immutable_check");
      await expect(
        db.query(
          "update private.booking_detail_changes set proposed='{}' where id=$1",
          [r.id],
        ),
      ).rejects.toThrow("immutable");
      await db.query("rollback to savepoint immutable_check");
    }));
  it("rolls back agreement and outbox together", () =>
    local(async (db, b) => {
      const r = await createDetailProposal(
        db,
        b,
        people.poster,
        await detailInput(db, b),
      );
      await db.query("savepoint acceptance");
      await respondDetailProposal(db, b, people.practitioner, r.id, "accept");
      await db.query("rollback to savepoint acceptance");
      expect(
        await changedEvent(db, r.id, "booking.details_changed"),
      ).toBeUndefined();
      expect(
        (await one(db, "select venue from public.jobs where id=$1", [b.job_id]))
          .venue,
      ).toBe("Private ground");
    }));
  it("serves proposal/review routes under the real API runtime with exact replay", async () => {
    const b = await fixture(),
      input = await detailInput(pool, b);
    const proposed = await call(
      `/bookings/${b.id}/detail-proposals`,
      "poster",
      "POST",
      input,
    );
    expect(proposed.status).toBe(200);
    const review = await call(`/bookings/${b.id}`, "practitioner");
    expect(review.data.detail_changes.history[0].can_respond).toBe(true);
    expect(
      (
        await call(
          `/bookings/${b.id}/detail-proposals/${proposed.data.id}/respond`,
          "finance",
          "POST",
          { action: "accept" },
        )
      ).status,
    ).toBe(403);
    const accepted = await call(
      `/bookings/${b.id}/detail-proposals/${proposed.data.id}/respond`,
      "practitioner",
      "POST",
      { action: "accept" },
    );
    expect(accepted.status).toBe(200);
    expect((await call(`/bookings/${b.id}`, "poster")).data.venue).toBe(
      "New training ground",
    );
    expect(
      (
        await call(
          `/bookings/${b.id}/detail-proposals`,
          "poster",
          "POST",
          input,
        )
      ).data.replayed,
    ).toBe(true);
  });
});
afterAll(async () => {
  const captures = new Set<string>();
  await transaction(async (db) => {
    // Stop the live expiry/reminder scheduler from producing a new event after
    // the cleanup snapshot. Match its booking-before-job lock order.
    await db.query(
      "select id from public.bookings where id=any($1::uuid[]) order by id for update",
      [bookings],
    );
    await db.query(
      "select id from public.jobs where id=any($1::uuid[]) order by id for update",
      [jobs],
    );
    const es = (
      await rows(
        db,
        "select id from private.outbox where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[]) or recipient_ids && $2::uuid[] for update",
        [[...jobs, ...bookings, org, ...users], users],
      )
    ).map((e) => e.id);
    for (const d of await rows(
      db,
      "select d.* from private.deliveries d join public.notifications n on n.id=d.notification_id where (n.event_id=any($1::uuid[]) or n.user_id=any($2::uuid[])) and d.smtp_message_id is not null",
      [es, users],
    )) {
      const e = await findLocalCapture(d);
      if (e.outcome === "matched") captures.add(e.capture_id);
    }
    await db.query(
      "delete from private.deliveries where notification_id in(select id from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[]))",
      [es, users],
    );
    await db.query(
      "delete from public.notifications where event_id=any($1::uuid[]) or user_id=any($2::uuid[])",
      [es, users],
    );
    await db.query("delete from private.outbox where id=any($1::uuid[])", [es]);
    await db.query(
      "delete from private.audit where resource_id=any($1::uuid[]) or actor_id=any($2::uuid[])",
      [[...jobs, ...bookings, org], users],
    );
    await db.query(
      "delete from private.booking_detail_changes where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query(
      "delete from public.reschedule_requests where booking_id=any($1::uuid[])",
      [bookings],
    );
    await db.query("delete from public.bookings where id=any($1::uuid[])", [
      bookings,
    ]);
    await db.query("delete from public.quotes where job_id=any($1::uuid[])", [
      jobs,
    ]);
    await db.query("delete from public.jobs where id=any($1::uuid[])", [jobs]);
    await db.query(
      "delete from public.credentials where user_id=any($1::uuid[])",
      [users],
    );
    await db.query("delete from public.memberships where organisation_id=$1", [
      org,
    ]);
    await db.query("delete from public.organisations where id=$1", [org]);
    await db.query("delete from public.profiles where id=any($1::uuid[])", [
      users,
    ]);
  });
  for (const id of users)
    expect((await authAdmin.auth.admin.deleteUser(id)).error).toBeNull();
  await deleteLocalCaptures(captures);
  await pool.end();
}, 30000);
