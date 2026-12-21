import { one, rows, ensure, type DB } from "./db.ts";
import { getJob, manages, jobManagers, matching } from "./domain.ts";
import { emit, audit } from "./events.ts";
import type { User } from "./auth.ts";

export async function canReopenFixture(db: DB, j: any) {
  return (
    j.cover_type === "fixture" &&
    j.status === "closed" &&
    !j.removed_at &&
    !!(await one(
      db,
      `select 1 from public.jobs where id=$1 and arrival_at>clock_timestamp()
   and not exists(select 1 from public.bookings where job_id=$1)
   and not exists(select 1 from private.replacement_requests where job_id=$1)`,
      [j.id],
    ))
  );
}
export async function reopenFixture(
  db: DB,
  id: string,
  u: User,
  expectedVersion: number,
) {
  const j = await getJob(db, id, true);
  const current = await one(
    db,
    "select * from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended' for no key update",
    [u.id],
  );
  ensure(current, 403, "Account access changed.");
  ensure(
    await manages(db, { ...u, ...current }, j),
    403,
    "Only a current request manager can reopen this fixture.",
  );
  const prior = await one(
    db,
    "select * from private.fixture_reopen_commands where job_id=$1 and from_version=$2",
    [j.id, expectedVersion],
  );
  if (prior) {
    ensure(
      prior.actor_id === u.id,
      409,
      "Another manager already reopened this version. Refresh the request.",
    );
    return { job: j, replayed: true };
  }
  ensure(
    j.version === expectedVersion,
    409,
    "This request changed. Refresh before reopening.",
  );
  ensure(
    await canReopenFixture(db, j),
    409,
    "Only a closed, unbooked fixture with a future arrival can reopen. Manage replacement searches from the original booking.",
  );
  const next = await one(
    db,
    "update public.jobs set status='open',version=version+1 where id=$1 returning *",
    [j.id],
  );
  const quotes = await rows(
    db,
    "update public.quotes set status='stale' where job_id=$1 and status='pending' returning practitioner_id",
    [j.id],
  );
  await db.query(
    "insert into private.fixture_reopen_commands(job_id,from_version,to_version,actor_id) values($1,$2,$3,$4)",
    [j.id, j.version, next.version, u.id],
  );
  const metadata = { fixture_version: next.version };
  await emit(
    db,
    "job.reopened",
    "job",
    j.id,
    u.id,
    await jobManagers(db, j),
    metadata,
  );
  await emit(
    db,
    "job.match_found",
    "job",
    j.id,
    u.id,
    await matching(db, next),
    metadata,
  );
  if (quotes.length)
    await emit(
      db,
      "quote.reconfirmation_needed",
      "job",
      j.id,
      u.id,
      quotes.map((q) => q.practitioner_id),
      metadata,
    );
  await audit(db, u.id, "job.reopened", j.id, {
    from_version: j.version,
    to_version: next.version,
  });
  return { job: next, replayed: false };
}

// Versioned notices are scoped to the exact publication and original audience.
// No admin bypass can turn a discovery notice into broader data access.
export function isFixturePublicationEvent(e: any) {
  return (
    e.event_type === "job.reopened" ||
    ([
      "job.published",
      "job.match_found",
      "job.closed",
      "quote.reconfirmation_needed",
    ].includes(e.event_type) &&
      Object.hasOwn(e.metadata ?? {}, "fixture_version"))
  );
}
export async function fixturePublicationContext(db: DB, e: any, uid: string) {
  if (
    e.resource_type !== "job" ||
    !e.recipient_ids.includes(uid) ||
    !Number.isInteger(e.metadata?.fixture_version)
  )
    return null;
  const j = await one(
    db,
    "select *,arrival_at>clock_timestamp() as future from public.jobs where id=$1",
    [e.resource_id],
  );
  const p = await one(
    db,
    "select 1 from public.profiles where id=$1 and account_state='active' and verification_status<>'suspended'",
    [uid],
  );
  const closed = e.event_type === "job.closed";
  if (
    !p ||
    !j ||
    j.removed_at ||
    j.cover_type !== "fixture" ||
    j.version !== e.metadata.fixture_version ||
    j.status !== (closed ? "closed" : "open") ||
    (!closed && !j.future)
  )
    return null;
  const manager = (await jobManagers(db, j)).includes(uid);
  if (["job.published", "job.reopened"].includes(e.event_type) && !manager)
    return null;
  if (
    e.event_type === "job.match_found" &&
    !(await matching(db, j, uid)).includes(uid)
  )
    return null;
  if (
    e.event_type === "quote.reconfirmation_needed" &&
    !(await one(
      db,
      "select 1 from public.quotes where job_id=$1 and practitioner_id=$2 and status='stale'",
      [j.id, uid],
    ))
  )
    return null;
  if (
    closed &&
    !manager &&
    !(await one(
      db,
      "select 1 from public.quotes where job_id=$1 and practitioner_id=$2",
      [j.id, uid],
    ))
  )
    return null;
  return {
    href: `/jobs/${j.id}`,
    body: closed
      ? "This cover request has closed. It is no longer accepting quotes."
      : e.event_type === "job.reopened"
        ? "Your cover request is open again. Eligible practitioners can send fresh quotes; previous quotes must be reconfirmed."
        : e.event_type === "quote.reconfirmation_needed"
          ? "This fixture has reopened. Review the current details and submit your quote again if you are still available."
          : e.event_type === "job.published"
            ? "Your cover request is open. Eligible practitioners can send quotes."
            : "A fixture matches your preferences. Review the current details and availability before quoting.",
  };
}
