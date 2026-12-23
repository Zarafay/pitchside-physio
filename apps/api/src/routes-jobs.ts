import { searchVenues } from "./venue-search.ts";
import { opportunitySearchRoutes } from "./opportunity-search.ts";
import { saveOpportunity } from "./saved-opportunities.ts";
import { prepareReplacement, linkReplacement } from "./replacement-cover.ts";
import { canReopenFixture, reopenFixture } from "./fixture-reopening.ts";
import { payAdvert, advertCanRenew } from "./advert-lifecycle.ts";
import { advertCheckoutConfiguration } from "./payments/advert-checkout.ts";
import { readMarketplacePolicy } from "./marketplace-settings.ts";
import type { Express } from "express";
import { z } from "zod";
import { user } from "./auth.ts";
import { pool, rows, one, transaction, ensure } from "./db.ts";
import { postingOrganisation } from "./organisation-context.ts";
import { emit, audit } from "./events.ts";
import {
  getJob,
  manages,
  jobManagers,
  safeJob,
  eligible,
  matching,
  jobInput,
  profileSummary,
  createThread,
  uuid,
} from "./domain.ts";
export function jobsRoutes(app: Express) {
  opportunitySearchRoutes(app);
  app.post("/api/v1/venues/search", async (req, res) => {
    user(req);
    const { venue, county } = z
      .object({
        venue: z.string().trim().min(3).max(180),
        county: z.string().trim().min(2).max(60),
      })
      .parse(req.body);
    try {
      res.json(await searchVenues(venue, county));
    } catch {
      res
        .status(503)
        .json({
          error:
            "Venue search is unavailable. Try again or choose a point on the map.",
        });
    }
  });
  app.post("/api/v1/jobs/:id/reopen", async (req, res) => {
    const u = user(req),
      v = z
        .object({ expected_version: z.number().int().positive() })
        .strict()
        .parse(req.body);
    const result = await transaction((db) =>
      reopenFixture(db, String(req.params.id), u, v.expected_version),
    );
    res.json({ ...safeJob(result.job), replayed: result.replayed });
  });
  app.patch("/api/v1/jobs/:id", async (req, res) => {
    const u = user(req);
    const updated = await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id), true);
      ensure(
        await manages(db, u, j),
        403,
        "Only the requester can edit this opportunity.",
      );
      if (Object.hasOwn(req.body, "organisation_id"))
        ensure(
          z.uuid().nullable().parse(req.body.organisation_id) ===
            j.organisation_id,
          409,
          "An existing opportunity cannot be moved between organisations. Create a new request.",
        );
      ensure(
        j.status === "open",
        409,
        "Use the booking reschedule flow after a quote has been selected.",
      );
      ensure(
        !j.removed_at &&
          (j.cover_type === "fixture" ||
            new Date(j.application_deadline) > new Date()),
        409,
        "Applications have closed. Review the advert period before making changes.",
      );
      ensure(
        Object.hasOwn(req.body, "venue_latitude") ===
          Object.hasOwn(req.body, "venue_longitude"),
        400,
        "Choose both venue coordinates or clear the pin.",
      );
      const v = jobInput.parse({
        ...j,
        starts_at: new Date(j.starts_at).toISOString(),
        ends_at: j.end_estimated ? null : new Date(j.ends_at).toISOString(),
        arrival_at: new Date(j.arrival_at).toISOString(),
        requested_application_deadline: j.requested_application_deadline
          ? new Date(j.requested_application_deadline).toISOString()
          : null,
        ...req.body,
      });
      // An older editor may echo the previous point while changing the address.
      // Clear that unchanged point; do not silently attach it to a new venue.
      if (
        (v.venue !== j.venue || v.county !== j.county) &&
        v.venue_latitude === j.venue_latitude &&
        v.venue_longitude === j.venue_longitude
      ) {
        v.venue_latitude = null;
        v.venue_longitude = null;
      }
      ensure(
        v.cover_type === j.cover_type,
        400,
        "Create a new opportunity to change cover type.",
      );
      const linked = await one(
        db,
        "select 1 from private.replacement_requests where job_id=$1",
        [j.id],
      );
      if (linked)
        for (const key of [
          "starts_at",
          "ends_at",
          "arrival_at",
          "sport",
          "county",
          "venue",
          "venue_latitude",
          "venue_longitude",
        ] as const)
          ensure(
            key.endsWith("_at")
              ? new Date(v[key] as string).getTime() ===
                  new Date(j[key]).getTime()
              : v[key] === j[key],
            409,
            "A linked replacement must keep the original fixture time and location.",
          );
      const endEstimated = Object.hasOwn(req.body, "ends_at")
        ? req.body.ends_at === null
        : j.end_estimated;
      if (linked)
        ensure(
          endEstimated === j.end_estimated,
          409,
          "Keep the original cover end.",
        );
      const updates = { ...v, end_estimated: endEstimated };
      const keys = Object.keys(updates);
      await db.query(
        `update public.jobs set ${keys.map((k, i) => `${k}=$${i + 2}`).join(",")},version=version+1 where id=$1`,
        [j.id, ...Object.values(updates)],
      );
      if (j.cover_type !== "fixture")
        await db.query(
          "update public.jobs set application_deadline=least(requested_application_deadline,advert_expires_at,ends_at) where id=$1",
          [j.id],
        );
      const people = await rows(
        db,
        "select practitioner_id from public.quotes where job_id=$1 union select practitioner_id from public.applications where job_id=$1",
        [j.id],
      );
      if (j.cover_type === "fixture") {
        await db.query(
          "update public.quotes set status='stale' where job_id=$1 and status='pending'",
          [j.id],
        );
        await emit(
          db,
          "quote.reconfirmation_needed",
          "job",
          j.id,
          u.id,
          people.map((p) => p.practitioner_id),
        );
      }
      await emit(
        db,
        j.cover_type === "fixture"
          ? "job.materially_updated"
          : "advert.updated",
        "job",
        j.id,
        u.id,
        [
          ...(await jobManagers(db, j)),
          ...people.map((p) => p.practitioner_id),
        ],
      );
      await audit(db, u.id, "job.updated", j.id, { version: j.version + 1 });
      const current = await getJob(db, j.id);
      if (
        current.cover_type === "fixture" &&
        (current.venue_latitude !== j.venue_latitude ||
          current.venue_longitude !== j.venue_longitude ||
          current.county !== j.county)
      )
        await emit(
          db,
          "job.match_found",
          "job",
          current.id,
          u.id,
          await matching(db, current),
          { fixture_version: current.version },
        );
      return current;
    });
    res.json(safeJob(updated));
  });
  app.get("/api/v1/jobs", async (req, res) => {
    const viewer =
      req.user?.verification_status !== "suspended" &&
      !req.user?.admin_mfa_required
        ? req.user
        : undefined;
    const search = String(req.query.q || "");
    const county = String(req.query.county || "");
    const sport = String(req.query.sport || "");
    const type = String(req.query.type || "");
    const mine = req.query.mine === "1";
    const owner = mine ? user(req).id : null;
    const list = await rows(
      pool,
      `select j.*,o.name organisation_name from public.jobs j left join public.organisations o on o.id=j.organisation_id where (($6 and ((j.organisation_id is null and j.owner_id=$5) or exists(select 1 from public.memberships m where m.organisation_id=j.organisation_id and m.user_id=$5 and m.role in ('owner','manager')))) or (not $6 and j.status='open' and (case when j.cover_type='fixture' then j.starts_at else j.application_deadline end)>clock_timestamp())) and ($1='' or concat(j.title,' ',j.sport,' ',j.county) ilike '%'||$1||'%') and ($2='' or j.county=$2) and ($3='' or j.sport=$3) and ($4='' or j.cover_type=$4) order by j.starts_at,j.id limit 100`,
      [search, county, sport, type, owner, mine],
    );
    const saved = viewer
      ? await rows(
          pool,
          "select job_id from public.saved_jobs where user_id=$1",
          [viewer.id],
        )
      : [];
    res.json(
      await Promise.all(
        list.map(async (j) => ({
          ...safeJob(j),
          is_owner: viewer ? await manages(pool, viewer, j) : false,
          saved: saved.some((s) => s.job_id === j.id),
        })),
      ),
    );
  });
  app.get("/api/v1/jobs/:id", async (req, res) => {
    const viewer =
      req.user?.verification_status !== "suspended" &&
      !req.user?.admin_mfa_required
        ? req.user
        : undefined;
    const j = await getJob(pool, String(req.params.id));
    const owns = viewer ? await manages(pool, viewer, j) : false;
    const ownQuote = viewer
      ? await one(
          pool,
          "select * from public.quotes where job_id=$1 and practitioner_id=$2",
          [j.id, viewer.id],
        )
      : null;
    const ownApplication = viewer
      ? await one(
          pool,
          "select * from public.applications where job_id=$1 and practitioner_id=$2",
          [j.id, viewer.id],
        )
      : null;
    ensure(
      owns ||
        (!j.removed_at &&
          (["open", "filled", "closed"].includes(j.status) ||
            (j.status === "expired" && !!ownApplication))),
      404,
      "Job not available.",
    );
    const policy = await readMarketplacePolicy();
    res.json({
      ...safeJob(j),
      saved:
        !!viewer &&
        !!(await one(
          pool,
          "select 1 from public.saved_jobs where user_id=$1 and job_id=$2",
          [viewer.id, j.id],
        )),
      is_owner: owns,
      advert_policy: {
        version: policy.version,
        price_minor: policy.advertPriceMinor,
        duration_days: policy.advertDurationDays,
        approved_for_launch: policy.approvedForLaunch,
      },
      advert_checkout: advertCheckoutConfiguration(),
      can_renew_advert: owns && advertCanRenew(j),
      can_reopen_fixture: owns && (await canReopenFixture(pool, j)),
      ...(owns && j.removed_at ? { removal_reason: j.removal_reason } : {}),
      eligible: viewer ? await eligible(pool, viewer, j) : false,
      my_quote: ownQuote,
      my_application: ownApplication,
      quote_count: (
        await one(
          pool,
          "select count(*)::int n from public.quotes where job_id=$1 and status<>$2",
          [j.id, "withdrawn"],
        )
      ).n,
    });
  });
  app.post("/api/v1/jobs", async (req, res) => {
    const u = user(req),
      data = jobInput.parse(req.body),
      context = z.uuid().nullable().optional().parse(req.body.organisation_id);
    const result = await transaction(async (db) => {
      const replacement =
        req.body.replacement === undefined
          ? null
          : await prepareReplacement(
              db,
              u,
              req.body.replacement,
              data,
              context,
            );
      if (replacement?.existing) return replacement.existing;
      const organisation = await postingOrganisation(db, u.id, context);
      const values = {
        ...data,
        end_estimated: replacement?.endEstimated ?? req.body.ends_at == null,
      };
      const keys = Object.keys(values);
      const j = await one(
        db,
        `insert into public.jobs(${keys.join(",")},owner_id,payer_id,organisation_id,status) values(${keys.map((_, i) => "$" + (i + 1)).join(",")},$${keys.length + 1},$${keys.length + 1},$${keys.length + 2},$${keys.length + 3}) returning *`,
        [
          ...Object.values(values),
          u.id,
          organisation,
          data.cover_type === "fixture" ? "open" : "awaiting_payment",
        ],
      );
      if (replacement) await linkReplacement(db, u, replacement, j);
      if (data.cover_type === "fixture")
        await emit(
          db,
          "job.published",
          "job",
          j.id,
          u.id,
          await jobManagers(db, j),
          { fixture_version: j.version },
        );
      if (data.cover_type === "fixture")
        await emit(
          db,
          replacement ? "replacement.match_found" : "job.match_found",
          "job",
          j.id,
          u.id,
          await matching(db, j),
          replacement ? {} : { fixture_version: j.version },
        );
      await audit(db, u.id, "job.created", j.id, {
        organisation_id: organisation,
      });
      return j;
    });
    res.status(201).json(safeJob(result));
  });
  app.patch("/api/v1/jobs/:id/save", async (req, res) => {
    const u = user(req),
      v = z.object({ saved: z.boolean() }).strict().parse(req.body);
    res.json(
      await transaction((db) =>
        saveOpportunity(db, u.id, String(req.params.id), v.saved),
      ),
    );
  });
  // Older clients keep the atomic toggle contract; current clients send state.
  app.post("/api/v1/jobs/:id/save", async (req, res) => {
    const u = user(req);
    z.object({}).strict().parse(req.body);
    res.json(
      await transaction((db) =>
        saveOpportunity(db, u.id, String(req.params.id)),
      ),
    );
  });
  app.post("/api/v1/jobs/:id/close", async (req, res) => {
    const u = user(req);
    const expected = z
      .number()
      .int()
      .positive()
      .optional()
      .parse(req.body.expected_version);
    await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id), true);
      ensure(
        await manages(db, u, j),
        403,
        "Only the requester can close this job.",
      );
      ensure(j.status === "open", 409, "Only open jobs can be closed.");
      ensure(
        expected === undefined || expected === j.version,
        409,
        "This request changed. Refresh before closing.",
      );
      await db.query(
        "update public.jobs set status='closed',version=version+1 where id=$1",
        [j.id],
      );
      const people = await rows(
        db,
        "select practitioner_id from public.quotes where job_id=$1 union select practitioner_id from public.applications where job_id=$1",
        [j.id],
      );
      await emit(
        db,
        j.cover_type === "fixture" ? "job.closed" : "advert.closed",
        "job",
        j.id,
        u.id,
        [
          ...(await jobManagers(db, j)),
          ...people.map((p) => p.practitioner_id),
        ],
        j.cover_type === "fixture" ? { fixture_version: j.version + 1 } : {},
      );
      await audit(db, u.id, "job.closed", j.id, { version: j.version + 1 });
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/jobs/:id/quotes", async (req, res) => {
    const u = user(req),
      data = z
        .object({ amount: z.number().int().positive().max(10000000) })
        .parse(req.body);
    const q = await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id), true);
      ensure(
        j.cover_type === "fixture" && j.status === "open",
        409,
        "This fixture is not open for quotes.",
      );
      ensure(
        !(await manages(db, u, j)),
        400,
        "You cannot quote on your own cover request.",
      );
      ensure(
        await eligible(db, u, j),
        403,
        "Approved qualifications and insurance valid for this fixture are required.",
      );
      const existing = await one(
        db,
        "select * from public.quotes where job_id=$1 and practitioner_id=$2",
        [j.id, u.id],
      );
      ensure(
        !existing ||
          ["pending", "withdrawn", "stale"].includes(existing.status),
        409,
        "This quote can no longer be amended.",
      );
      const count = await one(
        db,
        "select count(*)::int n from public.quotes where job_id=$1",
        [j.id],
      );
      const quote = await one(
        db,
        `insert into public.quotes(job_id,practitioner_id,amount,anonymous_label,job_version) values($1,$2,$3,$4,$5) on conflict(job_id,practitioner_id) do update set amount=excluded.amount,status='pending',version=quotes.version+1,job_version=excluded.job_version returning *`,
        [
          j.id,
          u.id,
          data.amount,
          `Practitioner ${String.fromCharCode(65 + count.n)}`,
          j.version,
        ],
      );
      await emit(
        db,
        existing ? "quote.amended" : "quote.submitted",
        "job",
        j.id,
        u.id,
        [...(await jobManagers(db, j)), u.id],
      );
      return quote;
    });
    res.status(201).json(q);
  });
  app.get("/api/v1/jobs/:id/quotes", async (req, res) => {
    const u = user(req),
      j = await getJob(pool, String(req.params.id));
    ensure(
      await manages(pool, u, j),
      403,
      "Only the requester can compare quotes.",
    );
    const quotes = await rows(
      pool,
      "select * from public.quotes where job_id=$1 and status<>'withdrawn' order by created_at",
      [j.id],
    );
    res.json(
      await Promise.all(
        quotes.map(async (q) => ({
          id: q.id,
          label: q.anonymous_label,
          amount: q.amount,
          status: q.status,
          version: q.version,
          ...(await profileSummary(pool, q.practitioner_id)),
        })),
      ),
    );
  });
  app.get("/api/v1/quotes", async (req, res) => {
    const u = user(req);
    res.json(
      await rows(
        pool,
        "select q.*,j.title,j.sport,j.county,j.starts_at from public.quotes q join public.jobs j on j.id=q.job_id where q.practitioner_id=$1 order by q.created_at desc",
        [u.id],
      ),
    );
  });
  app.post("/api/v1/quotes/:id/withdraw", async (req, res) => {
    const u = user(req);
    await transaction(async (db) => {
      const q = await one(
        db,
        "select * from public.quotes where id=$1 for update",
        [uuid.parse(req.params.id)],
      );
      ensure(q && q.practitioner_id === u.id, 404, "Quote not found.");
      ensure(
        ["pending", "stale"].includes(q.status),
        409,
        "Accepted or selected quotes cannot be withdrawn here.",
      );
      await db.query(
        "update public.quotes set status='withdrawn' where id=$1",
        [q.id],
      );
      const j = await getJob(db, q.job_id);
      await emit(db, "quote.withdrawn", "job", j.id, u.id, [
        ...(await jobManagers(db, j)),
        u.id,
      ]);
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/jobs/:id/conversation", async (req, res) => {
    const u = user(req);
    const id = await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id));
      const own = await manages(db, u, j);
      const candidate = own
        ? await one(
            db,
            "select practitioner_id from public.quotes where id=$1 and job_id=$2 union select practitioner_id from public.applications where id=$1 and job_id=$2",
            [uuid.parse(req.body.candidate_id), j.id],
          )
        : await one(
            db,
            "select practitioner_id from public.quotes where job_id=$1 and practitioner_id=$2 union select practitioner_id from public.applications where job_id=$1 and practitioner_id=$2",
            [j.id, u.id],
          );
      ensure(
        candidate,
        403,
        "Submit a quote or application before starting this conversation.",
      );
      return createThread(
        db,
        j,
        candidate.practitioner_id,
        j.cover_type === "fixture" ? "fixture" : "role",
      );
    });
    res.json({ id });
  });
  app.post("/api/v1/jobs/:id/apply", async (req, res) => {
    const u = user(req),
      data = z
        .object({
          rates: z.string().min(2).max(200),
          availability: z.string().min(3).max(500),
          message: z.string().max(2000).default(""),
          consent: z.literal(true),
        })
        .parse(req.body);
    const result = await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id), true);
      ensure(
        j.cover_type !== "fixture" &&
          j.status === "open" &&
          !j.removed_at &&
          !!(await one(
            db,
            "select 1 from public.jobs where id=$1 and application_deadline>clock_timestamp()",
            [j.id],
          )),
        409,
        "Applications are not open.",
      );
      ensure(
        !(await manages(db, u, j)) && (await eligible(db, u, j)),
        403,
        "You must be eligible for this role.",
      );
      const old = await one(
        db,
        "select id,status from public.applications where job_id=$1 and practitioner_id=$2",
        [j.id, u.id],
      );
      ensure(
        !old || ["submitted", "shortlisted"].includes(old.status),
        409,
        "This application is no longer editable.",
      );
      const a = await one(
        db,
        `insert into public.applications(job_id,practitioner_id,rates,availability,message) values($1,$2,$3,$4,$5) on conflict(job_id,practitioner_id) do update set rates=excluded.rates,availability=excluded.availability,message=excluded.message returning *`,
        [j.id, u.id, data.rates, data.availability, data.message],
      );
      await emit(
        db,
        old ? "application.updated" : "application.submitted",
        "job",
        j.id,
        u.id,
        [...(await jobManagers(db, j)), u.id],
      );
      return a;
    });
    res.json(result);
  });
  app.get("/api/v1/jobs/:id/applications", async (req, res) => {
    const u = user(req),
      j = await getJob(pool, String(req.params.id));
    ensure(
      j.cover_type !== "fixture" && (await manages(pool, u, j)),
      403,
      "Only this advertiser can review applicants.",
    );
    const a = await rows(
      pool,
      "select * from public.applications where job_id=$1 order by created_at",
      [j.id],
    );
    res.json(
      await Promise.all(
        a.map(async (x) => ({
          ...x,
          profile: await profileSummary(pool, x.practitioner_id, true),
        })),
      ),
    );
  });
  app.post("/api/v1/applications/:id/status", async (req, res) => {
    const u = user(req),
      status = z
        .enum(["shortlisted", "unsuccessful", "withdrawn"])
        .parse(req.body.status);
    await transaction(async (db) => {
      const hint = await one(
        db,
        "select job_id from public.applications where id=$1",
        [uuid.parse(req.params.id)],
      );
      ensure(hint, 404, "Application not found.");
      const j = await getJob(db, hint.job_id, true);
      const a = await one(
        db,
        "select * from public.applications where id=$1 for update",
        [req.params.id],
      );
      ensure(a, 404, "Application not found.");
      ensure(
        status === "withdrawn"
          ? a.practitioner_id === u.id
          : await manages(db, u, j),
        403,
        "This action is not permitted.",
      );
      if (a.status === status) return;
      ensure(
        ["submitted", "shortlisted"].includes(a.status),
        409,
        "This application already has a final outcome.",
      );
      ensure(
        status === "withdrawn" ||
          (!j.removed_at && ["open", "closed", "expired"].includes(j.status)),
        409,
        "This role no longer accepts recruitment decisions.",
      );
      await db.query("update public.applications set status=$2 where id=$1", [
        a.id,
        status,
      ]);
      await emit(db, `application.${status}`, "job", j.id, u.id, [
        a.practitioner_id,
        ...(await jobManagers(db, j)),
      ]);
    });
    res.json({ ok: true });
  });
  app.get("/api/v1/applications", async (req, res) => {
    const u = user(req);
    const offset = z.coerce
      .number()
      .int()
      .min(0)
      .max(100000)
      .default(0)
      .parse(req.query.offset);
    const items = await rows(
      pool,
      `select a.*,j.title,j.cover_type,j.county,j.status as job_status,j.application_deadline,
      (j.removed_at is null and j.status in ('open','closed','filled','expired')) as can_open,
      (a.status in ('submitted','shortlisted')) as can_withdraw
      from public.applications a join public.jobs j on j.id=a.job_id
      where a.practitioner_id=$1 order by a.created_at desc,a.id desc limit 26 offset $2`,
      [u.id, offset],
    );
    res.json({ items: items.slice(0, 25), has_more: items.length > 25 });
  });
  app.post("/api/v1/jobs/:id/fill", async (req, res) => {
    const u = user(req);
    z.object({}).strict().parse(req.body);
    await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id), true);
      ensure(
        j.cover_type !== "fixture" && (await manages(db, u, j)),
        403,
        "Only this advertiser can mark an ongoing role filled.",
      );
      ensure(!j.removed_at, 409, "A removed advert cannot be filled.");
      if (j.status === "filled") return;
      ensure(
        ["open", "closed", "expired"].includes(j.status),
        409,
        "Publish the advert before marking it filled.",
      );
      await db.query(
        "update public.jobs set status='filled',version=version+1 where id=$1",
        [j.id],
      );
      const applicants = await rows(
        db,
        "select practitioner_id from public.applications where job_id=$1 and status in ('submitted','shortlisted')",
        [j.id],
      );
      await emit(db, "advert.filled", "job", j.id, u.id, [
        ...(await jobManagers(db, j)),
        ...applicants.map((a) => a.practitioner_id),
      ]);
      await audit(db, u.id, "advert.filled", j.id);
    });
    res.json({ ok: true });
  });
  app.post("/api/v1/jobs/:id/advert-payment", async (req, res) => {
    const u = user(req);
    const v = z
      .object({
        simulate: z.literal(true),
        expected_policy_version: z.string().max(100).optional(),
      })
      .strict()
      .parse(req.body);
    await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id), true);
      ensure(
        j.cover_type !== "fixture" && (await manages(db, u, j)),
        403,
        "Only this advertiser may pay.",
      );
      await payAdvert(db, j, u.id, false, 0, null, v.expected_policy_version);
    });
    res.json({ ok: true, simulated: true, provisional_price: true });
  });
  app.post("/api/v1/jobs/:id/advert-renewal", async (req, res) => {
    const u = user(req),
      v = z
        .object({
          simulate: z.literal(true),
          expected_cycle: z.number().int().min(1),
          expected_policy_version: z.string().max(100).optional(),
          requested_application_deadline: z.iso
            .datetime()
            .nullable()
            .default(null),
        })
        .strict()
        .parse(req.body);
    const result = await transaction(async (db) => {
      const j = await getJob(db, String(req.params.id), true);
      ensure(
        j.cover_type !== "fixture" && (await manages(db, u, j)),
        403,
        "Only this advertiser may renew.",
      );
      return payAdvert(
        db,
        j,
        u.id,
        true,
        v.expected_cycle,
        v.requested_application_deadline,
        v.expected_policy_version,
      );
    });
    res.json({ ...result, simulated: true, provisional_price: true });
  });
}
