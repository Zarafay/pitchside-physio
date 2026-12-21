import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { one, rows, type DB } from "./db.ts";
import { emit } from "./events.ts";

export const unfilledReminderEvent = "job.unfilled_reminder";

// Arrival is the point at which cover is needed. Send only the currently
// useful window after downtime, never a burst of missed earlier reminders.
export function unfilledReminderHours(j: any, now: Date | string) {
  if (
    j.cover_type !== "fixture" ||
    j.status !== "open" ||
    j.removed_at ||
    j.has_live_booking
  )
    return null;
  const remaining = +new Date(j.arrival_at) - +new Date(now);
  if (!(remaining > 0)) return null;
  return (
    [...policy.unfilledFixtureReminderHours]
      .sort((a, b) => a - b)
      .find((hours) => remaining <= hours * 3600000) ?? null
  );
}

const projection = `select j.*,clock_timestamp() as db_now,
  exists(select 1 from public.bookings b where b.job_id=j.id and b.status<>'cancelled') as has_live_booking
  from public.jobs j`;

async function responsibleRequester(db: DB, j: any, uid: string) {
  return (
    uid === j.owner_id &&
    !!(await one(
      db,
      `select 1 from public.profiles p where p.id=$1
       and p.account_state='active' and p.verification_status<>'suspended'
       and ($2::uuid is null or exists(select 1 from public.memberships m
       where m.organisation_id=$2 and m.user_id=p.id and m.role in('owner','manager')))`,
      [uid, j.organisation_id],
    ))
  );
}

export async function scheduleUnfilledFixtures(db: DB, jobId?: string) {
  const list = await rows(
    db,
    `${projection} where j.cover_type='fixture' and j.status='open' and j.removed_at is null
     and j.arrival_at>clock_timestamp() and j.arrival_at<=clock_timestamp()+($2*interval '1 hour')
     and ($1::uuid is null or j.id=$1)
     and not exists(select 1 from public.bookings b where b.job_id=j.id and b.status<>'cancelled')
     and exists(select 1 from public.profiles p where p.id=j.owner_id and p.account_state='active'
       and p.verification_status<>'suspended' and (j.organisation_id is null or exists(
       select 1 from public.memberships m where m.organisation_id=j.organisation_id
       and m.user_id=p.id and m.role in('owner','manager'))))
     and not exists(select 1 from private.schedule_receipts r where r.key=
       'job.unfilled_reminder:'||j.id||':'||j.version||':'||
       (select min(hours)::text from unnest($3::int[]) hours
        where j.arrival_at<=clock_timestamp()+(hours*interval '1 hour')))
     order by j.arrival_at,j.id for update of j skip locked limit 100`,
    [
      jobId || null,
      Math.max(...policy.unfilledFixtureReminderHours),
      [...policy.unfilledFixtureReminderHours],
    ],
  );
  for (const j of list) {
    const hours = unfilledReminderHours(
      j,
      (await one(db, "select clock_timestamp() as now"))!.now,
    );
    if (!hours || !(await responsibleRequester(db, j, j.owner_id))) continue;
    const receipt = await one(
      db,
      "insert into private.schedule_receipts(key) values($1) on conflict do nothing returning key",
      [`${unfilledReminderEvent}:${j.id}:${j.version}:${hours}`],
    );
    if (!receipt) continue;
    await emit(db, unfilledReminderEvent, "job", j.id, null, [j.owner_id], {
      job_version: j.version,
      arrival_at: new Date(j.arrival_at).toISOString(),
      reminder_hours: hours,
      policy_version: policy.version,
    });
  }
}

// Used at fanout and again before SMTP: a queued reminder is not authority to
// reveal a removed club job, revive an old schedule or claim filled work is open.
export async function unfilledReminderContext(db: DB, e: any, uid: string) {
  if (e.event_type !== unfilledReminderEvent || e.resource_type !== "job")
    return null;
  const j = await one(db, `${projection} where j.id=$1`, [e.resource_id]);
  const hours = j ? unfilledReminderHours(j, j.db_now) : null;
  if (
    !j ||
    hours === null ||
    !e.recipient_ids.includes(uid) ||
    j.version !== e.metadata?.job_version ||
    new Date(j.arrival_at).toISOString() !== e.metadata?.arrival_at ||
    hours !== e.metadata?.reminder_hours ||
    e.metadata?.policy_version !== policy.version ||
    !(await responsibleRequester(db, j, uid))
  )
    return null;
  const arrival = new Date(j.arrival_at).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
  return {
    href: `/jobs/${j.id}`,
    body: `“${j.title}” still needs confirmed cover for arrival on ${arrival} (Ireland time). Review the fixture and any quotes. A quote alone does not confirm cover; the booking must be confirmed after payment. This reminder does not arrange or guarantee cover.`,
  };
}
