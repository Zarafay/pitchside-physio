import { mailAddress } from "./mail-identity.ts";
import { notificationVisibility } from "./operations-alerts.ts";
import {
  supportCaseExportSQL,
  supportStatusExportSQL,
} from "./support-projections.ts";
import { createHash } from "node:crypto";
import { one, ensure, type DB } from "./db.ts";
// Explicit projections: adding a database column cannot silently expand an export.
// One SQL statement gives every section the same committed database snapshot.
const sections: Record<string, string> = {
  student_profile: `select institution,course,study_year,completed_training,experience_competence,revision,status,review_note,reviewed_at,updated_at from private.student_profiles where user_id=$1`,
  student_profile_history: `select revision,action,document-'reviewed_by'-'user_id' as document,(actor_id=$1) as performed_by_you,created_at from private.student_profile_history where user_id=$1 order by revision`,
  travel_preferences: `select latitude,longitude,radius_km,revision,updated_at from private.practitioner_travel_preferences where user_id=$1`,
  booking_detail_agreements: `select r.id,r.booking_id,r.proposer_id=$1 proposed_by_you,r.responder_id=$1 responded_by_you,r.status,r.base_job_version,r.base_schedule_version,r.created_at,r.responded_at,r.expires_at,r.expiry_reason,r.policy_version from private.booking_detail_changes r join public.bookings b on b.id=r.booking_id where $1 in(b.requester_id,b.practitioner_id,b.payer_id) order by r.created_at,r.id`,
  advert_refund_reviews: `select v.id,v.order_id,v.instruction_id,v.outcome,v.created_at from private.advert_refund_review_resolutions v join private.advert_payment_orders a on a.id=v.order_id where a.payer_id=$1 order by v.created_at,v.id`,
  advert_payment_orders: `select id,job_id,advert_title,target_cycle,amount,currency,duration_days,policy_version,requested_application_deadline,status,provider_status,created_at,captured_at,published_at from private.advert_payment_orders where payer_id=$1 order by created_at,id`,
  advert_payment_history: `select e.id,e.order_id,e.event_type,e.status,e.received_at,e.processed_at from private.advert_provider_events e join private.advert_payment_orders a on a.id=e.order_id where a.payer_id=$1 and e.job_id=a.job_id and e.platform_id=a.platform_id and e.object_id=a.provider_object_id and (e.status='processed' or (e.status='review' and e.error='late_capture')) order by e.received_at,e.id`,
  advert_refund_instructions: `select id,order_id,amount,currency,status,revision,created_at,updated_at from private.advert_refund_instructions where payer_id=$1 order by created_at,id`,
  advert_refund_history: `select d.id,d.instruction_id,d.revision,d.status,d.created_at from private.advert_refund_decisions d join private.advert_refund_instructions r on r.id=d.instruction_id where r.payer_id=$1 order by d.created_at,d.id`,
  advert_refund_events: `select e.id,r.id instruction_id,e.event_type,e.status,e.received_at,e.processed_at from private.advert_refund_events e join private.advert_refund_observations o on o.id=e.observation_id and o.valid join private.advert_refund_instructions r on r.id=o.instruction_id where r.payer_id=$1 and e.status='processed' order by e.received_at,e.id`,
  advert_refund_executions: `select x.instruction_id,x.status,x.revision,x.first_started_at,x.updated_at,x.ledger_id receipt_id from private.advert_refund_executions x join private.advert_refund_instructions r on r.id=x.instruction_id where r.payer_id=$1 order by x.first_started_at,x.instruction_id`,
  advert_refund_attempts: `select x.id,x.instruction_id,x.operation,x.created_at from private.advert_refund_attempts x join private.advert_refund_instructions r on r.id=x.instruction_id where r.payer_id=$1 order by x.created_at,x.id`,
  advert_refund_observations: `select x.id,x.instruction_id,x.amount,x.currency,x.provider_status,x.created_at from private.advert_refund_observations x join private.advert_refund_instructions r on r.id=x.instruction_id where r.payer_id=$1 and x.valid order by x.created_at,x.id`,
  staff_access: `select permissions,revision,updated_at from private.staff_access where user_id=$1`,
  staff_access_changes: `select id,revision,permissions,reason,created_at,(actor_id=$1) performed_by_you from private.staff_access_changes where user_id=$1 or actor_id=$1 order by created_at,id`,
  bank_payouts: `select b.id,b.amount,b.currency,b.status,b.arrival_date,b.method,b.destination_type,b.automatic,b.created_at,b.checked_at from private.bank_payouts b join private.connect_accounts a on a.id=b.connect_id where a.user_id=$1 order by b.created_at,b.id`,
  bank_payout_history: `select t.id,t.payout_id,t.revision,t.status,t.arrival_date,t.created_at from private.bank_payout_transitions t join private.bank_payouts b on b.id=t.payout_id join private.connect_accounts a on a.id=b.connect_id where a.user_id=$1 order by t.created_at,t.id`,
  transfer_adjustments: `select r.id,t.booking_id,r.transfer_id,r.previous_amount,r.cumulative_amount,r.amount,r.currency,r.created_at,(r.recorded_by=$1) as recorded_by_you from private.transfer_adjustments r join private.practitioner_transfers t on t.id=r.transfer_id join public.bookings b on b.id=t.booking_id where b.practitioner_id=$1 or r.recorded_by=$1 order by r.created_at,r.id`,
  practitioner_transfers: `select t.id,t.booking_id,t.amount,t.amount_reversed,t.currency,t.status,t.error,t.created_at,t.submitted_at,(t.authorized_by=$1) as authorized_by_you from private.practitioner_transfers t join public.bookings b on b.id=t.booking_id where b.practitioner_id=$1 or t.authorized_by=$1 order by t.created_at,t.id`,
  payout_account_reviews: `select o.request_id,o.connect_id,o.action,o.reason,o.outcome,o.created_at,(o.actor_id=$1) as performed_by_you from private.connect_operations o join private.connect_accounts a on a.id=o.connect_id where a.user_id=$1 or o.actor_id=$1 order by o.created_at,o.request_id`,
  payout_account: `select id,state,details_submitted,payouts_enabled,transfers_active,requirements_due,pending_verification,created_at,checked_at from private.connect_accounts where user_id=$1 order by id`,
  payout_destination_changes: `select c.id,c.revision,c.created_at from private.connect_destination_changes c join private.connect_accounts a on a.id=c.connect_id where a.user_id=$1 order by c.created_at,c.id`,
  security_activity: `select id,status,version,public_note,created_at,updated_at from private.security_activity_reports where user_id=$1 order by created_at,id`,
  security_activity_history: `select t.report_id,t.version,t.action,t.public_note,t.created_at from private.security_activity_transitions t join private.security_activity_reports r on r.id=t.report_id where r.user_id=$1 order by t.created_at,t.report_id,t.version`,
  profile: `select id,full_name,email,profession,is_practitioner,verification_status,county,bio,experience_years,sports,preferred_counties,minimum_fee,notifications,created_at from public.profiles where id=$1`,
  memberships: `select organisation_id,role from public.memberships where user_id=$1 order by organisation_id`,
  authored_jobs: `select id,organisation_id,title,sport,county,venue,venue_latitude,venue_longitude,starts_at,ends_at,end_estimated,arrival_at,cover_type,status,profession,description,duties,equipment,budget,payment_basis,commitment,application_deadline,version,created_at from public.jobs where owner_id=$1 order by id`,
  quotes: `select id,job_id,amount,message,status,version,created_at from public.quotes where practitioner_id=$1 order by id`,
  applications: `select id,job_id,rates,availability,message,status,consent_at,created_at from public.applications where practitioner_id=$1 order by id`,
  bookings: `select id,job_id,(requester_id=$1) as requester,(practitioner_id=$1) as practitioner,(payer_id=$1) as payer,status,payment_status,payout_status,fee,platform_fee,currency,starts_at,ends_at,policy_version,created_at from public.bookings where $1 in(requester_id,practitioner_id,payer_id) order by id`,
  payments: `select p.id,p.booking_id,p.job_id,p.kind,p.amount,p.status,p.provider,p.created_at from public.payments p where p.payer_id=$1 or (p.kind='payout' and exists(select 1 from public.bookings b where b.id=p.booking_id and b.practitioner_id=$1)) order by p.id`,
  credential_information: `select i.id,i.credential_id,i.question,i.response,i.replacement_id,i.created_at,i.responded_at,i.closed_at,i.outcome,i.decision_note from private.credential_information i join public.credentials c on c.id=i.credential_id where c.user_id=$1 order by i.created_at,i.id`,
  credential_eligibility: `select valid_kinds,ever_valid_kinds,revision,policy_version,changed_at from private.credential_eligibility_state where user_id=$1`,
  credentials: `select id,kind,label,expires_at,status,created_at,(storage_path is not null) as has_document from public.credentials where user_id=$1 order by id`,
  authored_messages: `select id,conversation_id,body,status,created_at,released_at from public.messages where author_id=$1 order by id`,
  support_cases: supportCaseExportSQL,
  support_status_history: supportStatusExportSQL,
  authored_guest_replies: `select id,case_id,body,created_at,content_removed_at from private.guest_support_messages where author_kind='staff' and author_id=$1 order by created_at,id`,
  guest_email_review_receipts: `select request_id,kind,delivery_id,action,outcome,created_at from private.guest_mail_operations where actor_id=$1 order by created_at,request_id`,
  auth_email_review_receipts: `select request_id,delivery_id,action,prior_revision,created_at from private.auth_email_operations where actor_id=$1 order by created_at,request_id`,
  message_reports: `select id,message_id,category,description,status,created_at,reviewed_at,evidence_cleared_at from private.message_reports where reporter_id=$1 order by id`,
  case_files: `select id,case_id,request_id,label,mime,size_bytes,status,revision,created_at,uploaded_at,scanned_at from private.case_files where owner_id=$1 order by created_at,id`,
  case_evidence: `select id,case_id,question,response,status,revision,due_at,created_at,responded_at,withdrawn_at from private.case_evidence_requests where respondent_id=$1 order by created_at,id`,
  reported_cases: `select id,booking_id,category,description,status,created_at from public.cases where reporter_id=$1 order by id`,
  proposed_reschedules: `select id,booking_id,starts_at,ends_at,status,created_at,proposal_version,base_schedule_version,proposed_arrival_at,expires_at,responded_at,expiry_reason,policy_version from public.reschedule_requests where proposer_id=$1 order by id`,
  authored_reviews: `select id,booking_id,rating,body,status,created_at from public.reviews where author_id=$1 order by id`,
  availability: `select id,starts_at,ends_at,label from public.availability_blocks where user_id=$1 order by id`,
  saved_jobs: `select job_id from public.saved_jobs where user_id=$1 order by job_id`,
  notification_receipts: `select n.id,n.title,n.category,n.read_at,n.created_at from public.notifications n where n.user_id=$1 and ${notificationVisibility} order by n.id`,
  email_delivery_attempts: `select a.id,a.delivery_id,a.recipient,a.started_at,a.provider_id from private.email_provider_attempts a join private.deliveries d on d.id=a.delivery_id where d.user_id=$1 order by a.id`,
  email_delivery_receipts: `select r.message_id,r.attempt_id,r.provider_id,r.event_type,r.occurred_at,r.bounce_type,r.created_at from private.email_provider_receipts r join private.email_provider_attempts a on a.id=r.attempt_id join private.deliveries d on d.id=a.delivery_id where d.user_id=$1 order by r.created_at,r.message_id`,
  payer_consent: `select id,job_id,(proposer_id=$1) as proposer,(proposed_payer_id=$1) as proposed_payer,(previous_payer_id=$1) as previous_payer,status,created_at,expires_at,responded_at from private.payer_requests where $1 in(proposer_id,proposed_payer_id,previous_payer_id) order by id`,
  ownership_consent: `select id,organisation_id,(proposer_id=$1) as proposer,(target_id=$1) as recipient,status,created_at,expires_at,responded_at from private.ownership_requests where $1 in(proposer_id,target_id) order by id`,
  invitations: `select id,organisation_id,role,status,created_at,expires_at,responded_at,(inviter_id=$1) as inviter,(invitee_id=$1 or invitee_email=(select lower(email) from public.profiles where id=$1)) as recipient from public.organisation_invites where inviter_id=$1 or invitee_id=$1 or invitee_email=(select lower(email) from public.profiles where id=$1) order by id`,
  replacement_requests: `select id,original_booking_id,job_id,status,original_schedule_version,authority_confirmed_at,payer_acknowledged_at,original_review_acknowledged_at,created_at from private.replacement_requests where initiator_id=$1 order by id`,
  message_read_receipts: `select message_id,read_at from private.message_reads where user_id=$1 order by message_id`,
  conversation_preferences: `select conversation_id,last_read_at,email_muted from public.conversation_members where user_id=$1 order by conversation_id`,
  conversation_access_changes: `select id,gained,lost,created_at from private.conversation_access_changes where user_id=$1 order by created_at,id`,
  deletion_requests: `select id,status,version,created_at,updated_at,review_due_at,public_note from private.deletion_requests where user_id=$1 order by id`,
  devices: `select id,platform,enabled,created_at from private.device_tokens where user_id=$1 order by id`,
  profile_photo: `select 'image/jpeg' as mime,updated_at,encode(content,'base64') as content_base64 from private.profile_photos where user_id=$1`,
};
export const exportLimits = { rowsPerSection: 5000, bytes: 8388608 };
export async function buildAccountExport(db: DB, uid: string) {
  const fields = Object.entries(sections).map(
    ([key, sql]) =>
      `'${key}',(select coalesce(jsonb_agg(t),'[]'::jsonb) from (${sql} limit ${exportLimits.rowsPerSection + 1}) t)`,
  );
  // PostgreSQL caps function arguments at 100. Keep each object below that
  // limit while all sections still use one committed SQL snapshot.
  const objects: string[] = [];
  for (let i = 0; i < fields.length; i += 25)
    objects.push(`jsonb_build_object(${fields.slice(i, i + 25).join(",")})`);
  const result = await one(
    db,
    `select clock_timestamp() generated_at,${objects.join(" || ")} sections`,
    [uid],
  );
  for (const value of Object.values(result.sections) as any[][])
    ensure(
      value.length <= exportLimits.rowsPerSection,
      413,
      "This archive needs a larger export. Contact support; no partial file was created.",
    );
  const payload = JSON.stringify({
    format: "pitchside-account-export",
    version: 1,
    generated_at: result.generated_at,
    account_id: uid,
    currency_amounts: "integer minor units",
    scope: {
      included:
        "Your profile, activity and contributions; referenced IDs do not grant access to other accounts.",
      excluded: [
        "Other people’s profiles and authored messages; request an assisted privacy review for broader records.",
        "Authentication secrets, device tokens, internal security/moderation/privacy-review notes and provider identifiers.",
        "Credential document bytes; clean originals remain available individually in Profile & credentials.",
        "Job contact fields can contain another person’s details and require assisted review.",
      ],
      support: mailAddress(),
    },
    sections: result.sections,
  });
  ensure(
    Buffer.byteLength(payload) <= exportLimits.bytes,
    413,
    "This archive needs a larger export. Contact support; no partial file was created.",
  );
  return {
    payload,
    sha256: createHash("sha256").update(payload).digest("hex"),
    size_bytes: Buffer.byteLength(payload),
  };
}
export async function exportContext(db: DB, e: any, uid: string) {
  if (e.event_type !== "account.export_ready") return null;
  const ready = await one(
    db,
    `select 1 from private.account_exports x join public.profiles p on p.id=x.user_id where x.id=$1 and x.user_id=$2 and x.payload is not null and x.expires_at>clock_timestamp() and p.verification_status<>'suspended'`,
    [e.resource_id, uid],
  );
  return ready
    ? {
        href: "/settings",
        body: "Your account export is ready in Preferences. Sign in and confirm your password to download it. It expires 30 minutes after preparation. No archive is attached to this email.",
      }
    : null;
}
export async function expireAccountExports(db: DB) {
  // Bounded payload purge also removes newly suspended accounts' archives.
  await db.query(
    `update private.account_exports set payload=null where id in(select x.id from private.account_exports x join public.profiles p on p.id=x.user_id where payload is not null and (expires_at<=clock_timestamp() or p.verification_status='suspended') order by expires_at,id limit 100)`,
  );
  // Retain only bounded short-lived retry metadata, not archive contents.
  await db.query(
    `delete from private.account_exports where id in(select id from private.account_exports where payload is null and expires_at<clock_timestamp()-interval '1 day' order by expires_at,id limit 100)`,
  );
}
