import { estimatedCoverEnd } from "@pitchside/contracts/cover";
import { recordSupportReply } from "./support-response.ts";
import { recognitionBadges } from "./recognition.ts";
import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
import { clearedCredentialSQL } from "./document-quarantine.ts";
import { z } from "zod";
import { pool, rows, one, ensure, type DB } from "./db.ts";
import type { User } from "./auth.ts";
import { lockOrganisation } from "./organisation-lock.ts";
import { emit } from "./events.ts";
import { conversationRecipients } from "./conversation-access.ts";
export const uuid = z.string().uuid();
export const jobInput = z
  .object({
    title: z.string().min(6).max(160),
    sport: z.enum([
      "Gaelic football",
      "Hurling",
      "Camogie",
      "Soccer",
      "Rugby",
      "Athletics",
      "Other",
    ]),
    county: z.string().min(2).max(60),
    venue: z.string().min(3).max(180),
    venue_latitude: z.number().min(-90).max(90).nullable().default(null),
    venue_longitude: z.number().min(-180).max(180).nullable().default(null),
    starts_at: z.iso.datetime(),
    ends_at: z.iso.datetime().nullish(),
    arrival_at: z.iso.datetime(),
    cover_type: z.enum(["fixture", "seasonal", "yearly"]).default("fixture"),
    profession: z.string().min(2).max(80).default("Physiotherapist"),
    description: z.string().max(5000).default(""),
    duties: z.array(z.string().max(80)).default([]),
    equipment: z.string().max(120).default("Practitioner brings equipment"),
    budget: z.number().int().min(0).max(10000000).nullable().default(null),
    payment_basis: z.string().max(80).default("Per fixture"),
    requested_application_deadline: z.iso.datetime().nullable().default(null),
    commitment: z.string().max(200).default(""),
    contact_name: z.string().max(100).default(""),
    contact_phone: z.string().max(40).default(""),
  })
  .transform((j) => ({
    ...j,
    ends_at: j.ends_at ?? estimatedCoverEnd(j.starts_at),
  }))
  .refine(
    (j) => new Date(j.ends_at) > new Date(j.starts_at),
    "End must be after start",
  )
  .refine(
    (j) => new Date(j.arrival_at) <= new Date(j.starts_at),
    "Arrival must be at or before start",
  )
  .refine(
    (j) =>
      !j.requested_application_deadline ||
      (j.cover_type !== "fixture" &&
        new Date(j.requested_application_deadline) > new Date() &&
        new Date(j.requested_application_deadline) <= new Date(j.ends_at)),
    "Application deadline must be in the future and no later than the role end",
  )
  .refine((j) => new Date(j.starts_at) > new Date(), "Choose a future date")
  .refine(
    (j) => (j.venue_latitude === null) === (j.venue_longitude === null),
    "Choose both venue coordinates or clear the pin.",
  );
export async function getJob(db: DB, id: string, lock = false) {
  uuid.parse(id);
  if (lock) {
    const hint = await one(
      db,
      "select organisation_id from public.jobs where id=$1",
      [id],
    );
    await lockOrganisation(db, hint?.organisation_id);
  }
  const j = await one(
    db,
    `select j.*,o.name as organisation_name from public.jobs j left join public.organisations o on o.id=j.organisation_id where j.id=$1${lock ? " for update of j" : ""}`,
    [id],
  );
  ensure(j, 404, "This opportunity could not be found.");
  return j;
}
export async function manages(db: DB, u: User, j: any) {
  if (u.verification_status === "suspended" || u.admin_mfa_required)
    return false;
  return (
    u.is_admin ||
    (!j.organisation_id && j.owner_id === u.id) ||
    !!(
      j.organisation_id &&
      (await one(
        db,
        "select 1 from public.memberships where organisation_id=$1 and user_id=$2 and role in ('owner','manager')",
        [j.organisation_id, u.id],
      ))
    )
  );
}
export async function jobManagers(db: DB, j: any): Promise<string[]> {
  if (!j.organisation_id) return [j.owner_id];
  return (
    await rows(
      db,
      "select user_id from public.memberships where organisation_id=$1 and role in ('owner','manager')",
      [j.organisation_id],
    )
  ).map((m) => m.user_id);
}
export function safeJob(j: any) {
  const {
    contact_name,
    contact_phone,
    payer_id,
    owner_id,
    removed_by,
    removal_reason,
    ...safe
  } = j;
  return safe;
}
export async function eligible(db: DB, u: User, j: any) {
  if (
    await one(
      db,
      "select 1 from public.availability_blocks where user_id=$1 and tstzrange(starts_at,ends_at,'[)') && tstzrange($2::timestamptz,$3::timestamptz,'[)')",
      [u.id, j.arrival_at, j.ends_at],
    )
  )
    return false;
  if (!u.is_practitioner || u.verification_status !== "verified") return false;
  if (u.profession.toLowerCase().includes("student")) return false;
  if (
    j.profession !== "Any eligible practitioner" &&
    u.profession !== j.profession
  )
    return false;
  const valid = await rows(
    db,
    `select kind from public.credentials c where user_id=$1 and status='approved' and ${clearedCredentialSQL("c")} and (expires_at is null or expires_at >= ($2::timestamptz at time zone 'Europe/Dublin')::date)`,
    [u.id, j.ends_at],
  );
  return policy.requiredCredentialKinds.every((kind) =>
    valid.some((c) => c.kind === kind),
  );
}
export async function matching(db: DB, j: any, candidateId?: string) {
  // The same predicate serves publication and an individual delayed-delivery
  // recheck. Never rescan every practitioner for each recipient of a job alert.
  const people = await rows<{ id: string }>(
    db,
    `
    select p.id from public.profiles p
    left join private.practitioner_travel_preferences t on t.user_id=p.id
    where p.id<>$1 and ($9::uuid is null or p.id=$9)
      and p.account_state='active' and p.is_practitioner and not p.is_admin
      and p.verification_status='verified' and p.profession not ilike '%student%'
      and ($6='Any eligible practitioner' or p.profession=$6)
      and p.notifications->'discovery'='true'::jsonb and $2=any(p.sports)
      and (case when t.radius_km is null
        then cardinality(p.preferred_counties)=0 or $3=any(p.preferred_counties)
        else private.distance_km(t.latitude,t.longitude,$10::double precision,$11::double precision)<=t.radius_km end)
      and not exists(select 1 from public.memberships m where m.user_id=p.id
        and m.organisation_id=$7 and m.role in('owner','manager'))
      and not exists(select 1 from public.availability_blocks a where a.user_id=p.id
        and tstzrange(a.starts_at,a.ends_at,'[)') && tstzrange($4::timestamptz,$5::timestamptz,'[)'))
      and not exists(select 1 from public.bookings b where b.practitioner_id=p.id
        and b.status in('confirmed','awaiting_payment','disputed')
        and tstzrange(b.starts_at,b.ends_at,'[)') && tstzrange($4::timestamptz,$5::timestamptz,'[)'))
      and not exists(select 1 from unnest($8::text[]) required(kind)
        where not exists(select 1 from public.credentials c where c.user_id=p.id
          and c.kind=required.kind and c.status='approved' and ${clearedCredentialSQL("c")}
          and (c.expires_at is null or c.expires_at>=($5::timestamptz at time zone 'Europe/Dublin')::date)))
    order by p.id`,
    [
      j.owner_id,
      j.sport,
      j.county,
      j.arrival_at,
      j.ends_at,
      j.profession,
      j.organisation_id ?? null,
      policy.requiredCredentialKinds,
      candidateId ?? null,
      j.venue_latitude ?? null,
      j.venue_longitude ?? null,
    ],
  );
  return people.map((p) => p.id);
}
export async function booking(db: DB, id: string, u: User, lock = false) {
  uuid.parse(id);
  const b = await one(
    db,
    `select b.*,j.title,j.sport,j.county,j.venue,j.venue_latitude,j.venue_longitude,j.arrival_at,j.end_estimated,j.owner_id,j.organisation_id,o.name organisation_name,j.contact_name,j.contact_phone from public.bookings b join public.jobs j on j.id=b.job_id left join public.organisations o on o.id=j.organisation_id where b.id=$1${lock ? " for update of b" : ""}`,
    [id],
  );
  ensure(b, 404, "Booking not found.");
  ensure(
    u.is_admin ||
      [b.requester_id, b.practitioner_id, b.payer_id].includes(u.id) ||
      (await manages(db, u, b)),
    403,
    "You do not have access to this booking.",
  );
  return b;
}
export async function parties(db: DB, b: any, includePayer = true) {
  const org = await one(
    db,
    "select organisation_id from public.jobs where id=$1",
    [b.job_id],
  );
  const members = org?.organisation_id
    ? await rows(
        db,
        "select user_id from public.memberships where organisation_id=$1 and role in ('owner','manager')",
        [org.organisation_id],
      )
    : [];
  return [
    ...new Set([
      b.requester_id,
      b.practitioner_id,
      ...(includePayer ? [b.payer_id] : []),
      ...members.map((m) => m.user_id),
    ]),
  ];
}
export async function profileSummary(db: DB, id: string, full = false) {
  const p = await one(
    db,
    "select id,full_name,email,profession,experience_years,bio,county from public.profiles where id=$1",
    [id],
  );
  if (!p) return null;
  const badges = await rows(
    db,
    `select kind,label from public.credentials c where user_id=$1 and status='approved' and ${clearedCredentialSQL("c")} and (expires_at is null or expires_at>=(now() at time zone 'Europe/Dublin')::date)`,
    [id],
  );
  const ratings = await one(
    db,
    "select count(*)::int as review_count,round(avg(rating),1) as rating from public.reviews where practitioner_id=$1 and status='published'",
    [id],
  );
  return {
    profession: p.profession,
    experience_years: p.experience_years,
    badges,
    ...ratings,
    ...(full
      ? {
          name: p.full_name,
          email: p.email,
          bio: p.bio,
          county: p.county,
          recognition: await recognitionBadges(db, id),
        }
      : {}),
  };
}
export const structuredMessages = [
  "Is equipment available at the venue?",
  "I can arrive 30 minutes before the fixture.",
  "Could you confirm the expected finish time?",
  "Thank you. I will review the details.",
  "Are there any additional cover requirements?",
];
export async function createThread(
  db: DB,
  job: any,
  practitioner: string,
  kind: string,
  bookingId: string | null = null,
) {
  const old = await one(
    db,
    `select c.id from public.conversations c join public.conversation_members m on m.conversation_id=c.id where c.job_id=$1 and m.user_id=$2 and c.kind=$3 and (m.access_kind='candidate' or (m.access_kind='participant' and $4::uuid is null and m.user_id<>$5)) limit 1`,
    [job.id, practitioner, kind, job.organisation_id ?? null, job.owner_id],
  );
  if (old) return old.id;
  const c = await one(
    db,
    "insert into public.conversations(job_id,booking_id,kind) values($1,$2,$3) returning id",
    [job.id, bookingId, kind],
  );
  await db.query(
    "insert into public.conversation_members(conversation_id,user_id,access_kind) values($1,$2,$4),($1,$3,'candidate') on conflict do nothing",
    [
      c!.id,
      job.owner_id,
      practitioner,
      job.organisation_id ? "organisation_staff" : "participant",
    ],
  );
  return c!.id;
}
export async function releaseMessage(db: DB, msg: any, actor: string) {
  const c = await one(
    db,
    "select * from public.conversations where id=$1 for update",
    [msg.conversation_id],
  );
  ensure(
    c?.state === "open",
    409,
    "This conversation is closed. Reopen it before releasing a message.",
  );
  await db.query(
    "update public.messages set status='released',released_at=now() where id=$1",
    [msg.id],
  );
  const members = (await conversationRecipients(db, c.id)).filter(
    (id) => id !== msg.author_id,
  );
  await emit(
    db,
    `message.${c.kind}_released`,
    "conversation",
    c.id,
    actor,
    members,
    { message_id: msg.id, lifecycle_version: c.lifecycle_version },
  );
  if (c.kind === "support") await recordSupportReply(db, msg.id, c.id);
}
