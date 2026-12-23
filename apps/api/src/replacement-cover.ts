import { createHash } from "node:crypto";
import { z } from "zod";
import { one, ensure, type DB } from "./db.ts";
import type { User } from "./auth.ts";
import { lockOrganisation } from "./organisation-lock.ts";
import { booking, getJob, parties } from "./domain.ts";
import {
  canArrangeReplacement,
  replacementPossible,
} from "./replacement-context.ts";
import { emit, audit, admins } from "./events.ts";
export const replacementInput = z
  .object({
    original_booking_id: z.uuid(),
    schedule_version: z.number().int().positive(),
    request_key: z.uuid(),
    authority_confirmed: z.literal(true),
    payer_acknowledged: z.literal(true),
    original_review_acknowledged: z.literal(true),
  })
  .strict();
export async function prepareReplacement(
  db: DB,
  u: User,
  input: unknown,
  data: any,
  context: string | null | undefined,
) {
  const v = replacementInput.parse(input);
  ensure(context !== undefined, 400, "Choose who you are posting for.");
  const hint = await one(
    db,
    "select j.organisation_id from public.bookings b join public.jobs j on j.id=b.job_id where b.id=$1",
    [v.original_booking_id],
  );
  // Both organisations before booking rows; stable order also prevents cross-team
  // replacement requests acquiring the same pair of locks in reverse order.
  for (const id of [
    ...new Set([hint?.organisation_id, context].filter(Boolean)),
  ].sort())
    await lockOrganisation(db, id as string);
  const b = await booking(db, v.original_booking_id, u, true);
  ensure(
    await canArrangeReplacement(db, b, u.id),
    403,
    "Only the booked practitioner or a current requester manager may arrange replacement cover.",
  );
  const original = await getJob(db, b.job_id);
  // Location is inherited from the original cover, including legacy unpinned jobs.
  data.venue_latitude = original.venue_latitude;
  data.venue_longitude = original.venue_longitude;
  // Coordinates are inherited, not a caller-controlled replacement instruction.
  // Keep the pre-map command fingerprint so legacy retries still replay.
  const { venue_latitude, venue_longitude, ...commandData } = data;
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        data: commandData,
        context,
        version: v.schedule_version,
      }),
    )
    .digest("hex");
  const old = await one(
    db,
    "select * from private.replacement_requests where initiator_id=$1 and request_key=$2",
    [u.id, v.request_key],
  );
  if (old) {
    ensure(
      old.original_booking_id === b.id && old.input_hash === hash,
      409,
      "This request key was used for different replacement details.",
    );
    return { existing: await getJob(db, old.job_id) };
  }
  ensure(
    replacementPossible(b),
    409,
    "Replacement cover requires a future, previously confirmed booking.",
  );
  ensure(
    b.schedule_version === v.schedule_version,
    409,
    "The original booking changed. Reopen its replacement form.",
  );
  ensure(
    !(await one(
      db,
      "select 1 from private.replacement_requests where original_booking_id=$1 and status in('open','confirmed')",
      [b.id],
    )),
    409,
    "An active replacement already exists. Manage that request before creating another.",
  );
  ensure(
    data.cover_type === "fixture",
    400,
    "Replacement cover is a single-fixture request.",
  );
  for (const key of ["starts_at", "ends_at", "arrival_at"])
    ensure(
      new Date(data[key]).getTime() === new Date(original[key]).getTime(),
      409,
      "Keep the original fixture times. Reschedule the original booking first if they have changed.",
    );
  for (const key of ["sport", "county", "venue"])
    ensure(
      data[key] === original[key],
      409,
      "Replacement cover must keep the original sport and location.",
    );
  return { b, v, hash, endEstimated: original.end_estimated };
}
export async function linkReplacement(db: DB, u: User, prepared: any, j: any) {
  const { b, v, hash } = prepared;
  let c = await one(
    db,
    "select id from public.cases where booking_id=$1 and status<>'resolved'",
    [b.id],
  );
  if (b.status !== "cancelled" && !c) {
    c = await one(
      db,
      "insert into public.cases(booking_id,reporter_id,category,description) values($1,$2,'cancellation','Replacement cover requested with authority and separate payment acknowledgement. Review the original booking cancellation and settlement.') returning id",
      [b.id, u.id],
    );
    await db.query(
      "update public.bookings set status='disputed',payout_status=case when payout_status in('released','paid') then payout_status else 'paused' end,schedule_version=schedule_version+1 where id=$1",
      [b.id],
    );
    await emit(db, "cancellation.requested", "booking", b.id, u.id, [
      ...(await parties(db, b)),
      ...(await admins(db)),
    ]);
    await audit(db, u.id, "booking.case_opened", b.id, {
      category: "cancellation",
      source: "replacement",
    });
  }
  const r = await one(
    db,
    "insert into private.replacement_requests(original_booking_id,job_id,initiator_id,request_key,input_hash,original_schedule_version,case_id) values($1,$2,$3,$4,$5,$6,$7) returning id",
    [b.id, j.id, u.id, v.request_key, hash, v.schedule_version, c?.id ?? null],
  );
  await emit(db, "replacement.requested", "replacement_request", r.id, u.id, [
    ...(await parties(db, b)),
    u.id,
  ]);
  await audit(db, u.id, "replacement.requested", r.id, {
    original_booking_id: b.id,
    job_id: j.id,
    payer_id: j.payer_id,
    original_schedule_version: v.schedule_version,
  });
}
