import { financeNoticeSQL } from "./finance-notifications.ts";
import { one, type DB } from "./db.ts";

export const isOperationsAlert = (type: string) => type.startsWith("ops.");

// Revalidate stored authority, never a stale claim or the original audience alone.
export async function canReceiveOperationsAlert(
  db: DB,
  event: any,
  userId: string,
) {
  return (
    event.recipient_ids.includes(userId) &&
    !!(await one(
      db,
      "select 1 from public.profiles where id=$1 and is_admin and account_state='active' and verification_status<>'suspended'",
      [userId],
    ))
  );
}

// Used with notifications alias n; protects both listing and deep-link projection.
export const notificationVisibility = `exists (
  select 1 from private.outbox o where o.id=n.event_id and ((o.event_type not like 'student_profile.%' and o.resource_type<>'student_profile_change') or private.can_read_student_notice(o.id,n.user_id)) and ((o.event_type not like 'editorial.%' and o.resource_type<>'editorial_change') or private.can_read_editorial_notice(o.id,n.user_id)) and (o.event_type not in('account.suspended','account.restored') or private.can_read_account_status_notice(o.id,n.user_id)) and (o.resource_type<>'staff_invitation_history' or private.staff_invitation_notice_context(o.id,n.user_id) is not null) and (o.resource_type<>'moderation_flag_notice' or private.can_read_flag_notice(o.id,n.user_id)) and (o.resource_type<>'security_activity_report' or private.can_read_security_activity_notice(o.id,n.user_id)) and (o.resource_type<>'booking_detail_change' or private.can_read_booking_detail_notice(o.id,n.user_id)) and (o.event_type<>'payout.details_changed' or private.can_read_payout_detail_notice(o.id,n.user_id)) and (not ${financeNoticeSQL} or private.can_read_finance_notice(o.id,n.user_id)) and (
    (o.resource_type='advert_order' and private.can_read_advert_payment_notice(o.id,n.user_id)) or
    ((o.resource_type='credential' or o.event_type='account.practitioner_registered') and private.can_read_verification_notice(o.id,n.user_id)) or
    (o.event_type='staff.access_changed' and private.can_read_staff_access_notice(o.id,n.user_id)) or
    (o.event_type='support.contact_received' and n.user_id=any(o.recipient_ids) and private.has_staff_permission(n.user_id,'support')) or
    (o.resource_type='bank_payout_transition' and private.can_read_bank_payout_notice(o.id,n.user_id)) or
    (o.event_type in('transfer.submitted','transfer.failed','payout.reversed') and private.can_read_transfer_notice(o.id,n.user_id)) or
    (o.event_type in('connect.ready','connect.action_required') and private.can_read_connect_notice(o.id,n.user_id)) or
    (o.event_type in('support.guest_message_received','support.guest_reply_sent') and private.can_read_guest_support_notice(o.id,n.user_id)) or
    (o.event_type='support.response_overdue' and private.can_read_support_overdue(o.id,n.user_id)) or
    (o.event_type in('support.case_assigned','support.case_status_changed') and private.can_read_support_notice(o.id,n.user_id)) or
    (o.resource_type not in('bank_payout_transition','credential','advert_order') and o.event_type<>'account.practitioner_registered' and o.event_type not like 'ops.%' and o.event_type not in('staff.access_changed','transfer.submitted','transfer.failed','payout.reversed','connect.ready','connect.action_required','support.guest_message_received','support.guest_reply_sent','support.response_overdue','support.contact_received','support.case_assigned','support.case_status_changed')) or (
      (o.event_type like 'ops.%') and
      n.user_id=any(o.recipient_ids) and exists (
        select 1 from public.profiles p where p.id=n.user_id and p.is_admin
          and p.account_state='active' and p.verification_status<>'suspended'
      )
    )
  )
)`;
