import { readMarketplacePolicy } from "./marketplace-settings.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { one, rows, ensure, type DB } from "./db.ts";
import { emit, audit } from "./events.ts";
import { jobManagers, matching } from "./domain.ts";
import { advertCheckoutConfiguration } from "./payments/advert-checkout.ts";
export const scheduledAdvertTypes = new Set([
  "advert.expiry_reminder",
  "advert.expired",
]);
export function advertReminderDays(j: any, now: Date | string = new Date()) {
  if (
    j.cover_type === "fixture" ||
    j.status !== "open" ||
    j.removed_at ||
    !j.application_deadline
  )
    return null;
  const ms = +new Date(j.application_deadline) - +new Date(now);
  return ms > 0
    ? ([...policy.advertReminderDays]
        .sort((a, b) => a - b)
        .find((d) => ms <= d * 86400000) ?? null)
    : null;
}
export function advertCanRenew(j: any, now: Date | string = new Date()) {
  return (
    j.cover_type !== "fixture" &&
    !j.removed_at &&
    ["open", "expired"].includes(j.status) &&
    j.advert_cycle > 0 &&
    !!j.advert_expires_at &&
    +new Date(j.advert_expires_at) <= +new Date(now) &&
    +new Date(j.ends_at) > +new Date(now)
  );
}
export async function payAdvert(
  db: DB,
  j: any,
  actor: string,
  renew: boolean,
  expectedCycle: number,
  requested: string | null,
  expectedPolicyVersion?: string,
) {
  ensure(
    advertCheckoutConfiguration().available,
    503,
    "Advert payment is unavailable. No payment or publication was recorded.",
  );
  const cycle = expectedCycle + 1,
    key = `advert:${j.id}:cycle:${cycle}`;
  ensure(
    !(await one(
      db,
      "select 1 from private.advert_payment_orders where job_id=$1 and target_cycle=$2",
      [j.id, cycle],
    )),
    409,
    "This advert period already has a provider order. Reconcile that order before using another payment flow.",
  );
  if (
    j.advert_cycle === cycle &&
    (await one(
      db,
      "select id from public.payments where job_id=$1 and kind='advert' and status='paid' and provider='local_simulator' and idempotency_key in ($2,$3)",
      [j.id, key, cycle === 1 ? `advert:${j.id}` : key],
    ))
  ) {
    ensure(
      !renew ||
        (j.requested_application_deadline
          ? new Date(j.requested_application_deadline).toISOString()
          : null) === requested,
      409,
      "This renewal was already paid with different details. Refresh the advert.",
    );
    return { replayed: true, cycle };
  }
  ensure(
    j.advert_cycle === expectedCycle,
    409,
    "The advert period changed. Refresh before paying.",
  );
  const now = (await one(db, "select clock_timestamp() as now"))!.now;
  ensure(
    !j.removed_at && +new Date(j.ends_at) > +now,
    409,
    "This advert is no longer available for publication.",
  );
  ensure(
    renew ? advertCanRenew(j, now) : j.status === "awaiting_payment",
    409,
    renew
      ? "Only an expired paid period can be renewed. Closed or filled roles cannot be renewed."
      : "This advert is already processed.",
  );
  const cutoff = renew ? requested : j.requested_application_deadline;
  ensure(
    !cutoff ||
      (+new Date(cutoff) > +now && +new Date(cutoff) <= +new Date(j.ends_at)),
    400,
    "Choose an application deadline in the future and no later than the role end.",
  );
  const policy = await readMarketplacePolicy(db);
  ensure(
    !expectedPolicyVersion || expectedPolicyVersion === policy.version,
    409,
    "Advert pricing changed. Refresh the advert and review the current price before paying.",
  );
  await db.query(
    "insert into public.payments(job_id,payer_id,kind,amount,status,idempotency_key) values($1,$2,'advert',$3,'paid',$4)",
    [j.id, actor, policy.advertPriceMinor, key],
  );
  const updated = (await one(
    db,
    `update public.jobs set status='open',advert_cycle=$2,version=version+1,
    requested_application_deadline=$3,advert_expires_at=$4::timestamptz+($5*interval '1 day'),
    application_deadline=least($3::timestamptz,$4::timestamptz+($5*interval '1 day'),ends_at) where id=$1 returning *`,
    [j.id, cycle, cutoff, now, policy.advertDurationDays],
  ))!;
  const managers = await jobManagers(db, j);
  const metadata = { advert_cycle: cycle, policy_version: policy.version };
  await emit(
    db,
    "advert.payment_succeeded",
    "job",
    j.id,
    actor,
    [actor, ...managers],
    metadata,
  );
  await emit(
    db,
    renew ? "advert.renewed" : "advert.published",
    "job",
    j.id,
    actor,
    managers,
    metadata,
  );
  await emit(
    db,
    "advert.match_found",
    "job",
    j.id,
    actor,
    await matching(db, updated),
    metadata,
  );
  await audit(db, actor, renew ? "advert.renewed" : "advert.published", j.id, {
    ...metadata,
    simulated: true,
    amount: policy.advertPriceMinor,
  });
  return { replayed: false, cycle };
}
export async function scheduleAdvertReminders(db: DB, jobId?: string) {
  const list = await rows(
    db,
    `select * from public.jobs j where cover_type<>'fixture' and status='open' and removed_at is null
    and application_deadline>now() and application_deadline<=now()+($2*interval '1 day')
    and ($1::uuid is null or id=$1)
    and not exists(select 1 from private.schedule_receipts r where r.key='advert.expiry_reminder:'||j.id||':'||j.advert_cycle||':'||extract(epoch from j.application_deadline)::text||':'||(select min(days)::text from unnest($3::int[]) days where j.application_deadline<=now()+(days*interval '1 day')))
    order by application_deadline,id for update skip locked limit 100`,
    [
      jobId || null,
      Math.max(...policy.advertReminderDays),
      [...policy.advertReminderDays],
    ],
  );
  for (const j of list) {
    const phase = advertReminderDays(
      j,
      (await one(db, "select now() as now"))!.now,
    );
    if (!phase) continue;
    const receipt = await one(
      db,
      "insert into private.schedule_receipts(key) select 'advert.expiry_reminder:'||id||':'||advert_cycle||':'||extract(epoch from application_deadline)::text||':'||$2::text from public.jobs where id=$1 on conflict do nothing returning key",
      [j.id, phase],
    );
    if (!receipt) continue;
    await emit(
      db,
      "advert.expiry_reminder",
      "job",
      j.id,
      null,
      await jobManagers(db, j),
      {
        advert_cycle: j.advert_cycle,
        application_deadline: new Date(j.application_deadline).toISOString(),
        reminder_days: phase,
      },
    );
  }
}
export async function advertNotificationContext(
  db: DB,
  e: any,
  recipient: string,
) {
  const j = await one(db, "select * from public.jobs where id=$1", [
    e.resource_id,
  ]);
  if (
    !j ||
    j.cover_type === "fixture" ||
    j.removed_at ||
    !e.recipient_ids.includes(recipient) ||
    j.advert_cycle !== e.metadata.advert_cycle ||
    !j.application_deadline ||
    new Date(j.application_deadline).toISOString() !==
      e.metadata.application_deadline
  )
    return null;
  const now = (await one(db, "select clock_timestamp() as now"))!.now;
  if (
    e.event_type === "advert.expiry_reminder"
      ? advertReminderDays(j, now) !== e.metadata.reminder_days
      : j.status !== "expired" || +new Date(j.application_deadline) > +now
  )
    return null;
  const p = await one(
    db,
    "select id from public.profiles where id=$1 and verification_status<>'suspended'",
    [recipient],
  );
  if (!p) return null;
  const manager = (await jobManagers(db, j)).includes(recipient);
  if (
    !manager &&
    (e.event_type !== "advert.expired" ||
      !(await one(
        db,
        "select 1 from public.applications where job_id=$1 and practitioner_id=$2 and status in ('submitted','shortlisted')",
        [j.id, recipient],
      )))
  )
    return null;
  const date = new Date(j.application_deadline).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
  return {
    href: `/jobs/${j.id}`,
    body:
      e.event_type === "advert.expiry_reminder"
        ? `Applications for “${j.title}” close on ${date} (Ireland time). Review applicants before the deadline. Paid-period renewal is available after that period expires; it does not guarantee applications or an appointment.`
        : `Applications for “${j.title}” closed on ${date} (Ireland time). Existing applications and shortlists are retained. ${manager ? "Review candidates or renew after the paid period expires." : "You can still review your application history."}`,
  };
}
