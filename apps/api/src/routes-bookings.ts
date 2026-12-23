import { bookingEligibilityView } from "./booking-eligibility.ts";
import {
  bookingDetailsView,
  detailProposalInput,
  createDetailProposal,
  respondDetailProposal,
} from "./booking-detail-changes.ts";
import { bookingCases } from "./case-privacy.ts";
import {
  createProposal,
  respondProposal,
  rescheduleProjection,
} from "./reschedule-lifecycle.ts";
import {
  replacementSummary,
  replacementPossible,
  canArrangeReplacement,
} from "./replacement-context.ts";
import { checkoutConfiguration } from "./payments/checkout.ts";
import { payerReady } from "./payer-context.ts";
import { completionAuthority } from "./completion-authority.ts";
import { confirmPaidBooking } from "./payment-confirmation.ts";
import { readMarketplacePolicy } from "./marketplace-settings.ts";
import type { Express } from "express";
import { z } from "zod";
import { user, type User } from "./auth.ts";
import { pool, one, rows, transaction, ensure, type DB } from "./db.ts";
import { emit, audit, admins } from "./events.ts";
import {
  booking,
  getJob,
  manages,
  jobManagers,
  eligible,
  parties,
  profileSummary,
  createThread,
  uuid,
} from "./domain.ts";
async function visible(db: DB, b: any, u: User) {
  const revealed = !!b.identity_revealed_at;
  const { practitioner_id, quote_id, contact_name, contact_phone, ...safe } = b;
  return {
    ...safe,
    eligibility: await bookingEligibilityView(db, b.id),
    ...(u.id === practitioner_id || u.is_admin
      ? {
          transfer: await one(
            db,
            "select status,amount,amount_reversed,currency from private.practitioner_transfers where booking_id=$1 and status<>'cancelled'",
            [b.id],
          ),
        }
      : {}),
    is_practitioner: u.id === practitioner_id,
    is_requester: u.id === b.requester_id || (await manages(db, u, b)),
    is_payer: u.id === b.payer_id,
    can_complete: await completionAuthority(db, b, u.id),
    can_review: u.id === b.requester_id,
    can_reschedule:
      b.status === "confirmed" &&
      b.payment_status === "paid" &&
      new Date(b.starts_at) > new Date() &&
      (u.id === practitioner_id || (await completionAuthority(db, b, u.id))) &&
      !(await one(
        db,
        "select 1 from private.booking_detail_changes where booking_id=$1 and status='pending' and private.booking_detail_inactive(id) is null",
        [b.id],
      )) &&
      !(await one(
        db,
        "select 1 from private.replacement_requests where (job_id=$1 or original_booking_id=$2) and status in('open','confirmed')",
        [b.job_id, b.id],
      )),
    practitioner: revealed
      ? await profileSummary(db, practitioner_id, true)
      : { name: "Identity available after payment" },
    ...(revealed ? { contact_name, contact_phone } : {}),
    simulated: b.payment_provider === "local_simulator",
    ...(b.payer_id === u.id
      ? { checkout: checkoutConfiguration(b.payment_provider) }
      : {}),
  };
}
export function bookingRoutes(app: Express) {
  app.get("/api/v1/bookings/:id/replacement-context", async (req, res) => {
    const u = user(req),
      b = await booking(pool, String(req.params.id), u);
    ensure(
      await canArrangeReplacement(pool, b, u.id),
      403,
      "Only the booked practitioner or a current requester manager may arrange replacement cover.",
    );
    ensure(
      replacementPossible(b),
      409,
      "Replacement cover requires a future, previously confirmed booking.",
    );
    const j = await getJob(pool, b.job_id);
    res.json({
      original_booking_id: b.id,
      schedule_version: b.schedule_version,
      original_status: b.status,
      template: {
        title: `Replacement: ${j.title}`.slice(0, 160),
        sport: j.sport,
        county: j.county,
        venue: j.venue,
        starts_at: j.starts_at,
        ends_at: j.ends_at,
        end_estimated: j.end_estimated,
        arrival_at: j.arrival_at,
        profession: j.profession,
        description: j.description,
        duties: j.duties,
        equipment: j.equipment,
        budget: j.budget,
      },
      ...(await replacementSummary(pool, b, u.id)),
    });
  });
  app.post("/api/v1/quotes/:id/select", async (req, res) => {
    const u = user(req),
      version = z.number().int().positive().parse(req.body.version);
    const result = await transaction(async (db) => {
      const hint = await one(
        db,
        "select job_id from public.quotes where id=$1",
        [uuid.parse(req.params.id)],
      );
      ensure(hint, 404, "Quote not found.");
      const j = await getJob(db, hint.job_id, true);
      ensure(
        await manages(db, u, j),
        403,
        "Only the requester can select a quote.",
      );
      const q = await one(
        db,
        "select * from public.quotes where id=$1 for update",
        [req.params.id],
      );
      const old = await one(
        db,
        "select id from public.bookings where quote_id=$1 and status='awaiting_payment'",
        [q.id],
      );
      if (old) return old;
      ensure(
        j.status === "open" && q.status === "pending",
        409,
        "This quote is no longer available.",
      );
      ensure(
        q.version === version && q.job_version === j.version,
        409,
        "The quote changed. Please review it again.",
      );
      ensure(
        await payerReady(db, j),
        409,
        "A current payer must accept payment responsibility for this fixture version before selecting a quote.",
      );
      ensure(
        await completionAuthority(
          db,
          { requester_id: j.owner_id, organisation_id: j.organisation_id },
          j.owner_id,
        ),
        409,
        "The job poster must still be an active owner or manager to confirm completion. Resolve the poster's organisation access before booking.",
      );
      ensure(
        q.practitioner_id !== j.payer_id,
        400,
        "The selected practitioner cannot also be this booking's payer.",
      );
      ensure(
        new Date(j.arrival_at) > new Date(),
        409,
        "This fixture has already reached its arrival time.",
      );
      const p = await one<User>(
        db,
        "select * from public.profiles where id=$1 for update",
        [q.practitioner_id],
      );
      ensure(
        p && (await eligible(db, p, j)),
        409,
        "This practitioner is no longer eligible for the fixture.",
      );
      const policy = await readMarketplacePolicy(db);
      const b = await one(
        db,
        `insert into public.bookings(job_id,quote_id,requester_id,practitioner_id,payer_id,fee,starts_at,ends_at,reserved_until,platform_fee,policy_version,payment_provider) values($1,$2,$3,$4,$5,$6,$7,$8,now()+($9 * interval '1 minute'),$10,$11,$12) returning id`,
        [
          j.id,
          q.id,
          j.owner_id,
          q.practitioner_id,
          j.payer_id,
          q.amount,
          j.arrival_at,
          j.ends_at,
          policy.reservationMinutes,
          policy.fixturePlatformFeeMinor,
          policy.version,
          process.env.PAYMENT_PROVIDER === "stripe_test"
            ? "stripe_test"
            : "local_simulator",
        ],
      );
      await db.query("update public.jobs set status='reserved' where id=$1", [
        j.id,
      ]);
      await db.query("update public.quotes set status='selected' where id=$1", [
        q.id,
      ]);
      await emit(db, "quote.selected_awaiting_payment", "booking", b.id, u.id, [
        ...(await jobManagers(db, j)),
        j.payer_id,
        q.practitioner_id,
      ]);
      return b;
    });
    res.json(result);
  });
  app.get("/api/v1/bookings", async (req, res) => {
    const u = user(req);
    const bs = await rows(
      pool,
      `select b.*,j.title,j.sport,j.county,j.venue,j.end_estimated,j.owner_id,j.organisation_id,o.name organisation_name from public.bookings b join public.jobs j on j.id=b.job_id left join public.organisations o on o.id=j.organisation_id where $1 in(b.requester_id,b.practitioner_id,b.payer_id) or exists(select 1 from public.memberships m where m.organisation_id=j.organisation_id and m.user_id=$1 and m.role in ('owner','manager')) order by b.starts_at`,
      [u.id],
    );
    res.json(await Promise.all(bs.map((b) => visible(pool, b, u))));
  });
  app.get("/api/v1/bookings/:id", async (req, res) => {
    const u = user(req),
      b = await booking(pool, String(req.params.id), u);
    res.json({
      ...(await visible(pool, b, u)),
      replacement: await replacementSummary(pool, b, u.id),
      cases: await bookingCases(pool, b.id, u),
      detail_changes: await bookingDetailsView(pool, b, u),
      reschedules: await rows(
        pool,
        `select r.*,case when r.status='pending' and r.inactive_reason is not null then 'expired' else r.status end as status from (${rescheduleProjection}) r where r.booking_id=$1 order by r.proposal_version desc`,
        [b.id],
      ),
      own_review:
        (await one(
          pool,
          "select rating,body,status from public.reviews where booking_id=$1 and author_id=$2",
          [b.id, u.id],
        )) || null,
    });
  });
  app.post("/api/v1/bookings/:id/pay", async (req, res) => {
    const u = user(req);
    ensure(
      req.body.simulate === true &&
        process.env.PAYMENT_PROVIDER === "local_simulator",
      400,
      "Acknowledge the local payment simulation.",
    );
    await transaction(async (db) => {
      const b = await booking(db, String(req.params.id), u, true);
      ensure(b.payer_id === u.id, 403, "Only the assigned payer may pay.");
      ensure(
        b.payment_provider === "local_simulator",
        409,
        "Use the configured provider payment flow for this booking.",
      );
      if (b.payment_status === "paid") return;
      ensure(
        b.status === "awaiting_payment" &&
          new Date(b.reserved_until) > new Date(),
        409,
        "This reservation expired. Request a new quote selection.",
      );
      const j = await getJob(db, b.job_id, true),
        p = await one<User>(
          db,
          "select * from public.profiles where id=$1 for update",
          [b.practitioner_id],
        );
      ensure(
        p && (await eligible(db, p, j)),
        409,
        "Practitioner eligibility changed. Payment is blocked.",
      );
      await db.query(
        "insert into public.payments(booking_id,payer_id,kind,amount,status,idempotency_key) values($1,$2,'fixture',$3,'paid',$4) on conflict do nothing",
        [b.id, u.id, b.fee + b.platform_fee, `fixture:${b.id}`],
      );
      await confirmPaidBooking(db, b, j, u.id);
    });
    res.json({ ok: true, simulated: true });
  });
  app.post("/api/v1/bookings/:id/complete", async (req, res) => {
    const u = user(req);
    z.object({}).strict().parse(req.body);
    await transaction(async (db) => {
      const b = await booking(db, String(req.params.id), u, true);
      ensure(
        await completionAuthority(db, b, u.id, true),
        403,
        "Only the job poster with current organisation authority can confirm completion.",
      );
      if (b.status === "completed") return;
      ensure(
        b.payment_status === "paid" &&
          !["paused", "released", "paid"].includes(b.payout_status) &&
          !(await one(
            db,
            "select 1 from public.cases where booking_id=$1 and status<>'resolved'",
            [b.id],
          )),
        409,
        "Payment or an open review must be resolved before confirming completion.",
      );
      ensure(
        ["confirmed", "awaiting_completion"].includes(b.status) &&
          new Date(b.ends_at) <= new Date(),
        409,
        "Completion is available after the fixture ends.",
      );
      await db.query(
        "update public.bookings set status='completed',payout_status='pending' where id=$1",
        [b.id],
      );
      await audit(db, u.id, "booking.completion_confirmed", b.id);
      await emit(
        db,
        "booking.completed",
        "booking",
        b.id,
        u.id,
        await parties(db, b),
      );
      await emit(db, "payout.pending", "booking", b.id, u.id, [
        b.practitioner_id,
      ]);
      await emit(db, "review.requested", "booking", b.id, u.id, [
        b.requester_id,
      ]);
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/bookings/:id/cases", async (req, res) => {
    const u = user(req),
      data = z
        .object({
          category: z.enum(["cancellation", "dispute", "no_show"]),
          description: z.string().min(10).max(4000),
        })
        .parse(req.body);
    await transaction(async (db) => {
      const b = await booking(db, String(req.params.id), u, true);
      ensure(
        ["confirmed", "awaiting_completion", "completed", "disputed"].includes(
          b.status,
        ),
        409,
        "This booking cannot be reviewed.",
      );
      ensure(
        !(await one(
          db,
          "select 1 from public.cases where booking_id=$1 and status<>'resolved'",
          [b.id],
        )),
        409,
        "An open case already exists for this booking.",
      );
      await db.query(
        "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,$3,$4)",
        [b.id, u.id, data.category, data.description],
      );
      await db.query(
        "update public.bookings set status='disputed',payout_status=case when payout_status in ('released','paid') then payout_status else 'paused' end,schedule_version=schedule_version+1 where id=$1",
        [b.id],
      );
      await emit(
        db,
        data.category === "cancellation"
          ? "cancellation.requested"
          : data.category === "no_show"
            ? "noshow.reported"
            : "dispute.opened",
        "booking",
        b.id,
        u.id,
        [...(await parties(db, b)), ...(await admins(db))],
      );
      await audit(db, u.id, "booking.case_opened", b.id, {
        category: data.category,
      });
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/bookings/:id/detail-proposals", async (req, res) => {
    const u = user(req),
      data = detailProposalInput.parse(req.body);
    res.json(
      await transaction(async (db) => {
        const b = await booking(db, uuid.parse(req.params.id), u, true);
        return createDetailProposal(db, b, u, data);
      }),
    );
  });
  app.post(
    "/api/v1/bookings/:id/detail-proposals/:proposal/respond",
    async (req, res) => {
      const u = user(req),
        id = uuid.parse(req.params.proposal),
        action = z
          .enum(["accept", "decline", "withdraw"])
          .parse(req.body.action);
      const result = await transaction(async (db) => {
        const b = await booking(db, uuid.parse(req.params.id), u, true);
        return respondDetailProposal(db, b, u, id, action);
      });
      ensure(
        !("expired" in result),
        409,
        "This details proposal is no longer active. Reload to see the current arrangements.",
      );
      res.json(result);
    },
  );
  app.post("/api/v1/bookings/:id/reschedule", async (req, res) => {
    const u = user(req),
      data = z
        .object({ starts_at: z.iso.datetime(), ends_at: z.iso.datetime() })
        .refine(
          (x) =>
            new Date(x.starts_at) > new Date() &&
            new Date(x.ends_at) > new Date(x.starts_at),
          "Choose a future valid time",
        )
        .parse(req.body);
    const result = await transaction(async (db) => {
      const b = await booking(db, uuid.parse(req.params.id), u, true);
      return createProposal(db, b, u, data.starts_at, data.ends_at);
    });
    res.json(result);
  });
  app.post("/api/v1/reschedules/:id/respond", async (req, res) => {
    const u = user(req),
      id = uuid.parse(req.params.id),
      accept = z.boolean().parse(req.body.accept);
    const result = await transaction(async (db) => {
      const hint = await one(
        db,
        "select booking_id,proposer_id from public.reschedule_requests where id=$1",
        [id],
      );
      ensure(hint, 404, "Proposal not found.");
      const b = await booking(db, hint.booking_id, u, true);
      ensure(
        (b.practitioner_id === u.id ||
          (await completionAuthority(db, b, u.id, true))) &&
          u.id !== hint.proposer_id,
        403,
        "The other booking party must respond.",
      );
      return respondProposal(db, b, id, u, accept);
    });
    ensure(
      !("expired" in result),
      409,
      "This proposal is no longer active. It did not change the booking time.",
    );
    res.json(result);
  });
  app.post("/api/v1/bookings/:id/review", async (req, res) => {
    const u = user(req),
      data = z
        .object({
          rating: z.number().int().min(1).max(5),
          body: z.string().min(5).max(2000),
        })
        .parse(req.body);
    await transaction(async (db) => {
      const b = await booking(db, String(req.params.id), u, true);
      ensure(
        b.requester_id === u.id && b.status === "completed",
        403,
        "Only completed bookings can be reviewed by the requester.",
      );
      await db.query(
        "insert into public.reviews(booking_id,author_id,practitioner_id,rating,body) values($1,$2,$3,$4,$5)",
        [b.id, u.id, b.practitioner_id, data.rating, data.body],
      );
      await emit(db, "review.moderation_update", "booking", b.id, u.id, [
        u.id,
        ...(await admins(db)),
      ]);
    });
    res.json({ ok: true });
  });
}
