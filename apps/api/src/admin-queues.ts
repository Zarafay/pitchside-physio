import { emailCapacityQueueSQL } from "./email-capacity-monitor.ts";
import { authEmailQueueSQL } from "./auth-email-operations.ts";
import { bankPayoutQueueSQL } from "./payments/bank-payout-routes.ts";
import { bankPayoutScanQueueSQL } from "./payments/bank-payout-discovery.ts";
import { transferQueueSQL } from "./payments/practitioner-transfers.ts";
import { guestEmailQueueSQL } from "./guest-email-operations.ts";
import { connectQueueSQL } from "./payments/connect-operations.ts";
import { providerDeadlineReminderPhases } from "@pitchside/contracts/provider-dispute-deadlines";
import { providerDeadlineStateSQL } from "./payments/provider-dispute-deadlines.ts";
import { readAdminPage, type AdminPageSource } from "./admin-page.ts";
import { z } from "zod";
import {
  adminQueueDefinitions,
  adminQueueNames,
  type AdminQueue,
} from "@pitchside/contracts/admin-queues";
import { rows, transaction, type DB } from "./db.ts";

const sources: Record<AdminQueue, AdminPageSource> = {
  bank_payout_scans: {
    sql: bankPayoutScanQueueSQL,
    newest: true,
    filters: {
      attention: "attempts>=6 or error_code is not null",
      active: "in_progress",
      completed: "last_completed_at is not null and not in_progress",
    },
  },
  bank_payouts: {
    sql: bankPayoutQueueSQL,
    newest: true,
    filters: {
      attention:
        "status='failed' or sync_error is not null or sync_attempts>=6",
      failed: "status='failed'",
      pending: "status in('pending','in_transit')",
      paid: "status='paid'",
      canceled: "status='canceled'",
    },
  },
  transfers: {
    sql: transferQueueSQL,
    filters: {
      attention: "status is null or status<>'submitted' or amount_reversed>0",
      held: "status='held'",
      submitted: "status='submitted' and amount_reversed=0",
      reversed: "amount_reversed>0",
      queued: "status in('queued','verifying','dispatching')",
    },
  },
  connect_accounts: {
    sql: connectQueueSQL,
    filters: {
      attention:
        "create_error is not null or sync_error is not null or sync_attempts>=6 or (not linked and create_started_at<clock_timestamp()-interval '23 hours')",
      creation: "not linked and create_started_at is not null",
      sync: "linked and (sync_error is not null or sync_attempts>=6)",
      linked: "linked",
    },
  },
  email_capacity: {
    sql: emailCapacityQueueSQL,
    filters: {
      attention:
        "enabled and (availability not in('available','rate_limited') or observer_state in('missing','expired','overdue','failed'))",
      available: "availability in('available','rate_limited')",
      disabled: "not enabled",
    },
  },
  auth_email: {
    sql: authEmailQueueSQL,
    filters: {
      attention:
        "(status in('failed','ambiguous') or feedback_status in('bounced','complained','rejected','review')) and ops_closed_at is null",
      queued: "status='queued'",
      sending: "status='sending'",
      accepted: "status='accepted'",
      closed: "ops_closed_at is not null",
      inactive: "status in('expired','superseded','suppressed')",
    },
  },
  guest_email: {
    sql: guestEmailQueueSQL,
    textId: true,
    filters: {
      attention: "status in('failed','ambiguous') and ops_closed_at is null",
      queued: "status='queued'",
      sending: "status='sending'",
      accepted: "status='accepted'",
      closed: "ops_closed_at is not null",
      suppressed: "status='suppressed'",
      verification: "kind='verification'",
      update: "kind='update'",
    },
  },
  contacts: {
    sql: "select id,name,email,topic,message,created_at,created_at queue_time,concat(id,' ',name,' ',email,' ',topic) search_text,(select max(verified_at) from private.guest_support_challenges g where g.contact_id=c.id and g.revoked_at is null) email_verified_at from private.support_contacts c",
    newest: true,
  },
  incidents: {
    sql: `select id,kind,component,source_service,source_role,source_operation,worker_task,worker_problem,worker_failure_category,worker_failure_stage,status,cycle,revision,opened_at,observed_at,acknowledged_at,recovered_at,reminded_at,acknowledgement_due_at,
    (select jsonb_build_object('id',r.id,'user_id',r.user_id,'status',r.status,'version',r.version,'public_note',r.public_note,'reported_at',r.created_at) from private.security_activity_reports r where r.incident_id=private.operational_incidents.id) security_report,opened_at queue_time,concat(kind,' ',replace(kind,'_',' '),' ',component,' ',source_service,' ',replace(source_service,'_',' '),' ',source_role,' ',source_operation,' ',worker_task,' ',replace(worker_task,'-',' '),' ',worker_problem,' ',id) search_text from private.operational_incidents`,
    filters: {
      attention: "status<>'recovered'",
      open: "status='open'",
      acknowledged: "status='acknowledged'",
      recovered: "status='recovered'",
    },
  },
  file_cleanup: {
    sql: `select id,status,attempts,revision,cycle,incident_open,requested_at,next_attempt_at,removed_at,last_failed_at,error_code,requested_at queue_time,concat(id,' ',error_code) search_text from private.case_file_cleanup`,
    filters: {
      attention: "status='failed'",
      active: "status in('queued','removing')",
      removed: "status='removed'",
    },
  },
  payouts: {
    sql: `select b.id,b.fee,b.payout_status,b.status,b.payment_provider,j.title,p.full_name,
    exists(select 1 from public.cases c where c.booking_id=b.id and c.status<>'resolved') has_open_case,
    b.ends_at queue_time,concat(j.title,' ',p.full_name,' ',b.id) search_text
    from public.bookings b join public.jobs j on j.id=b.job_id join public.profiles p on p.id=b.practitioner_id
    where b.payment_status='paid' and b.status in('completed','disputed')`,
    filters: {
      attention: "payout_status in('pending','paused','failed')",
      pending: "payout_status='pending'",
      paused: "payout_status='paused'",
      paid: "payout_status='paid'",
    },
  },
  completion_reviews: {
    sql: `select b.id,j.title,b.ends_at,b.status,b.payout_status,s.created_at escalated_at,
    b.ends_at queue_time,concat(j.title,' ',b.id) search_text from public.bookings b join public.jobs j on j.id=b.job_id
    join private.schedule_receipts s on s.key='booking.nonresponse_escalated:'||b.id::text||':'||b.schedule_version::text
    where b.status='awaiting_completion' and b.payment_status='paid'
    and not exists(select 1 from public.cases c where c.booking_id=b.id and c.status<>'resolved')`,
  },
  payments: {
    sql: `select a.id,a.booking_id,a.provider_object_id,a.amount,a.currency,a.status,a.review_reason,a.created_at,j.title,c.status cancellation_status,
    a.created_at queue_time,concat(j.title,' ',a.id,' ',a.provider_object_id) search_text
    from private.payment_attempts a join public.bookings b on b.id=a.booking_id join public.jobs j on j.id=b.job_id left join private.payment_cancellations c on c.attempt_id=a.id`,
    filters: {
      attention:
        "status in('review_required','failed') or cancellation_status in('queued','dispatching','held')",
      cancellation: "cancellation_status in('queued','dispatching','held')",
      succeeded: "status='succeeded'",
      processing: "status='processing'",
    },
    newest: true,
  },
  provider_events: {
    sql: `select id,event_type,object_id,status,attempts,error,received_at,
    received_at queue_time,concat(event_type,' ',id,' ',object_id) search_text from private.provider_events`,
    filters: {
      attention: "status in('pending','review')",
      review: "status='review'",
      processed: "status='processed'",
      ignored: "status='ignored'",
    },
    textId: true,
  },
  messages: {
    sql: `select m.id,m.conversation_id,m.author_id,m.body,m.status,m.created_at,j.title,c.state conversation_state,
    m.created_at queue_time,concat(j.title,' ',m.body,' ',m.id) search_text
    from public.messages m join public.conversations c on c.id=m.conversation_id left join public.jobs j on j.id=c.job_id where m.status='pending'`,
  },
  cases: {
    sql: `select c.id,c.booking_id,c.reporter_id,c.category,c.description,c.status,c.resolution,c.created_at,c.review_version,j.title,b.payment_provider,d.id provider_dispute_id,d.status provider_dispute_status,d.amount provider_dispute_amount,d.currency provider_dispute_currency,d.evidence_due_at,d.balance_review_reason,${providerDeadlineStateSQL()} evidence_deadline_state,
    c.created_at queue_time,concat(j.title,' ',c.category,' ',c.description,' ',c.id,' ',d.id) search_text
    from public.cases c left join public.bookings b on b.id=c.booking_id left join public.jobs j on j.id=b.job_id left join private.provider_disputes d on d.case_id=c.id`,
    filters: {
      attention: "status in('open','reviewing')",
      open: "status='open'",
      reviewing: "status='reviewing'",
      provider_due: `evidence_deadline_state in(${providerDeadlineReminderPhases.map((p) => `'${p}'`).join(",")})`,
      provider_overdue: "evidence_deadline_state='overdue'",
      provider_missing_deadline: "evidence_deadline_state='missing'",
      resolved: "status='resolved'",
    },
  },
  deliveries: {
    sql: `select d.id,d.channel,d.delivery_role,d.status,d.attempts,d.error,d.created_at,d.reconciled_at,d.email_provider,d.email_feedback_status,d.email_feedback_at,d.email_queue_scope is not null queued_transport,ep.status publication_status,ep.attempts publication_attempts,pj.push_devices,pj.push_accepted,pj.push_failed,pj.push_pending,pj.push_ambiguous,pj.push_service_accepted,pj.push_feedback_failed,pj.push_feedback_review,
    (d.smtp_message_id is not null and coalesce(d.email_provider,'mailpit')='mailpit') has_attempt_snapshot,case when d.delivery_role='former_email' then 'Email change security notice (former address)' else coalesce(n.title,'Organisation invitation email') end title,
    d.created_at queue_time,concat(n.title,' ',d.id,' ',d.channel) search_text
    from private.deliveries d left join public.notifications n on n.id=d.notification_id left join lateral (select status,attempts from private.email_publications where delivery_id=d.id order by delivery_attempt desc limit 1) ep on true
    left join lateral(select count(*)::int push_devices,count(*) filter(where status='accepted')::int push_accepted,count(*) filter(where status='failed')::int push_failed,count(*) filter(where status in('queued','sending'))::int push_pending,count(*) filter(where status='ambiguous')::int push_ambiguous,count(*) filter(where feedback_status='service_accepted')::int push_service_accepted,count(*) filter(where feedback_status='failed')::int push_feedback_failed,count(*) filter(where feedback_status='review')::int push_feedback_review from private.push_jobs where delivery_id=d.id) pj on true`,
    filters: {
      attention:
        "error in('EMAIL_QUEUE_PUBLISH_RETRY','PUSH_PLANNING_RETRY') or status in('ambiguous','failed') or email_feedback_status in('bounced','complained','rejected','review')",
      feedback:
        "email_feedback_status is not null or push_service_accepted>0 or push_feedback_failed>0 or push_feedback_review>0",
      failed: "status='failed'",
      ambiguous: "status='ambiguous'",
      queued: "status='queued'",
      sending: "status='sending'",
      accepted: "status='accepted'",
      suppressed: "status='suppressed'",
      unsupported: "status='unsupported'",
    },
  },
  outbox: {
    sql: `select e.id,e.event_type,e.created_at,e.attempts,e.error,
    case when p.status='pending' then greatest(e.next_attempt_at,p.next_attempt_at) else e.next_attempt_at end next_attempt_at,
    e.dead_lettered_at,e.replay_count,e.queue_scope is not null queued_transport,
    p.status publication_status,p.attempts publication_attempts,
    case when e.dead_lettered_at is null then 'retrying' else 'dead_letter' end status,
    e.created_at queue_time,concat(e.event_type,' ',e.id) search_text from private.outbox e
    left join private.outbox_publications p on p.event_id=e.id and p.replay_count=e.replay_count and p.fanout_attempt=e.attempts
    where e.processed_at is null and e.error is not null`,
    filters: {
      dead_letter: "status='dead_letter'",
      retrying: "status='retrying'",
    },
  },
  reviews: {
    sql: `select r.id,r.rating,r.body,r.status,r.created_at,p.full_name,
    r.created_at queue_time,concat(p.full_name,' ',r.body,' ',r.id) search_text
    from public.reviews r join public.profiles p on p.id=r.author_id where r.status='pending'`,
  },
  audit: {
    sql: `select id,event,resource_id,created_at,created_at queue_time,concat(event,' ',resource_id,' ',id) search_text from private.audit`,
    newest: true,
  },
};
export function adminQueueName(value: unknown): AdminQueue {
  return z.enum(adminQueueNames as [AdminQueue, ...AdminQueue[]]).parse(value);
}
export async function readAdminQueue(name: AdminQueue, input: unknown) {
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    return readAdminPage(
      db,
      sources[name],
      adminQueueDefinitions[name].filters,
      [name],
      input,
    );
  });
}
export async function adminQueueCounts(db: DB) {
  const counts = await rows(
    db,
    adminQueueNames
      .map((name) => {
        const filter = adminQueueDefinitions[name].filters[0][0];
        return `select '${name}' queue,count(*)::int total from (${sources[name].sql}) queue where ${sources[name].filters?.[filter] ?? "true"}`;
      })
      .join(" union all "),
  );
  return Object.fromEntries(counts.map((x) => [x.queue, x.total]));
}
