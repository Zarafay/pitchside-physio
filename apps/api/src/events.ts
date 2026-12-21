import { mailAddress, mailSender } from "./mail-identity.ts";
import { webLink } from "./origins.ts";
import {
  studentEvents,
  studentNoticeContext,
} from "./student-notifications.ts";
import {
  editorialEvents,
  editorialNoticeContext,
} from "./editorial-notifications.ts";
import { accountStatusEvents, accountStatusContext } from "./account-status.ts";
import { flagEvents, flagNoticeContext } from "./flag-notifications.ts";
import { badgeEvents, badgeNoticeContext } from "./badge-notifications.ts";
import {
  securityActivityEvents,
  securityActivityContext,
} from "./security-activity.ts";
import { advertPaymentNotice } from "./payments/advert-notifications.ts";
import {
  isFinanceNotice,
  financeNoticeContext,
} from "./finance-notifications.ts";
import { staffAccessNoticeContext } from "./staff-access.ts";
import {
  isBankPayoutNotice,
  bankPayoutNoticeContext,
} from "./payments/bank-payout-notifications.ts";
import {
  transferEvents,
  transferNoticeContext,
} from "./payments/transfer-notifications.ts";
import {
  connectEvents,
  connectNoticeContext,
} from "./payments/connect-notifications.ts";
import {
  guestMessageEvents,
  guestMessageContext,
} from "./guest-support-messages.ts";
import { supportOverdueContext } from "./support-response.ts";
import { incidentContext } from "./operational-incidents.ts";
import { isCaseDecisionEvent, caseDecisionContext } from "./case-decisions.ts";
import { conversationAccessNoticeContext } from "./conversation-access-notices.ts";
import {
  conversationLifecycleEvents,
  conversationLifecycleContext,
} from "./conversation-lifecycle.ts";
import {
  isFixturePublicationEvent,
  fixturePublicationContext,
} from "./fixture-reopening.ts";
import { recordEmailProviderOutcome } from "./email-provider-health.ts";
import {
  isOperationsAlert,
  canReceiveOperationsAlert,
} from "./operations-alerts.ts";
import { caseFileEvents, caseFileContext } from "./case-files.ts";
import { caseEvidenceEvents, caseEvidenceContext } from "./case-evidence.ts";
import {
  bookingEligibilityEvents,
  bookingEligibilityContext,
} from "./booking-eligibility.ts";
import {
  credentialTransitionEvents,
  credentialTransitionContext,
} from "./credential-eligibility.ts";
import { reportEvents, reportContext } from "./message-reports.ts";
import { EmailTransportError, type EmailTransport } from "./email-transport.ts";
import { bindSesResponse } from "./ses-feedback.ts";
import { reserveNotificationEmailCapacity } from "./email-capacity.ts";
import { bindFanoutEmailQueue } from "./fanout-email-routing.ts";
import {
  FANOUT_RECIPIENT_BATCH_SIZE,
  FANOUT_MAX_BATCHES_PER_CYCLE,
  FANOUT_CYCLE_BUDGET_MS,
} from "./fanout-policy.ts";
import { formerEmailContext } from "./email-change-notice.ts";
import {
  cancellationEvents,
  cancellationContext,
} from "./payments/payment-cancellations.ts";
import {
  refundRequestEvents,
  refundRequestContext,
} from "./payments/refund-requests.ts";
import {
  isRecoveryNotification,
  recoveryNotificationContext,
} from "./payments/provider-recovery.ts";
import {
  providerDeadlineContext,
  providerDeadlineEvents,
} from "./payments/provider-dispute-deadlines.ts";
import { balanceContext, balanceEvents } from "./payments/provider-balances.ts";
import {
  chargebackEvents,
  chargebackContext,
} from "./payments/provider-disputes.ts";
import {
  detailEvents,
  bookingDetailNoticeContext,
} from "./booking-detail-changes.ts";
import { rescheduleEvents, rescheduleContext } from "./reschedule-lifecycle.ts";
import {
  informationEvents,
  informationContext,
} from "./credential-information.ts";
import {
  replacementEvents,
  replacementNotificationContext,
} from "./replacement-context.ts";
import {
  unfilledReminderEvent,
  unfilledReminderContext,
} from "./unfilled-fixtures.ts";
import { closureContext, closureEvents } from "./account-closure.ts";
import { deletionEvents, deletionContext } from "./deletion-requests.ts";
import { exportContext } from "./account-export.ts";
import { ownershipEvents, ownershipContext } from "./ownership-context.ts";
import {
  scheduledAdvertTypes,
  advertNotificationContext,
} from "./advert-lifecycle.ts";
import {
  scheduledCredentialTypes,
  scheduledCredentialContext,
  credentialAudience,
} from "./credential-notifications.ts";
import catalog from "../../../output/planning/notification-event-catalog.v2.json" with { type: "json" };
import {
  registrationEvent,
  registrationContext,
} from "./registration-notifications.ts";
import { cleanupEvents, cleanupContext } from "./case-file-cleanup.ts";
import { randomUUID } from "node:crypto";
import type { DB } from "./db.ts";
import { one, rows, pool, transaction } from "./db.ts";
import nodemailer from "nodemailer";
import {
  notificationWorkClassShape,
  type NotificationWorkClass,
} from "./notification-work-class.ts";
import type { SendMailOptions } from "nodemailer";
import {
  invitationEventTypes,
  invitationContext,
} from "./invitation-context.ts";
import { payerEventTypes, payerNotificationContext } from "./payer-context.ts";
import { accessibleConversation } from "./conversation-access.ts";
import { contactNoticeContext } from "./public-contact.ts";
import { supportCaseEvents, supportCaseContext } from "./support-cases.ts";
import { emailContentHash } from "./email-evidence.ts";
import {
  scheduledBookingContext,
  scheduledBookingTypes,
} from "./booking-notifications.ts";
export const definitions = new Map<string, any>(
  catalog.events.map((e: any) => [e.event_type, e]),
);
export async function emit(
  db: DB,
  type: string,
  resource: string,
  id: string | null,
  actor: string | null,
  recipients: string[],
  metadata: Record<string, unknown> = {},
) {
  if (!definitions.has(type)) throw new Error(`Uncatalogued event ${type}`);
  await db.query(
    "insert into private.outbox(event_type,resource_type,resource_id,actor_id,recipient_ids,metadata) values($1,$2,$3,$4,$5,$6)",
    [type, resource, id, actor, [...new Set(recipients)], metadata],
  );
}
export async function audit(
  db: DB,
  actor: string | null,
  event: string,
  id: string | null,
  detail: Record<string, unknown> = {},
) {
  await db.query(
    "insert into private.audit(actor_id,event,resource_id,detail) values($1,$2,$3,$4)",
    [actor, event, id, detail],
  );
}
export async function admins(
  db: DB,
  permission?: "support" | "verification" | "finance",
) {
  return (
    await rows(
      db,
      "select id from public.profiles where (is_admin=true or private.has_staff_permission(id,$1)) and account_state='active' and verification_status<>'suspended'",
      [permission ?? null],
    )
  ).map((x: any) => x.id);
}
async function releasedMessageAvailable(db: DB, e: any) {
  const kind = /^message\.(fixture|booking|role|support)_released$/.exec(
    e.event_type,
  )?.[1];
  if (!kind) return true;
  const messageId = e.metadata?.message_id;
  // Only pre-lifecycle events may omit the version. Malformed values must not
  // silently become version 1 or bypass the current conversation state guard.
  const version =
    e.metadata?.lifecycle_version === undefined
      ? 1
      : e.metadata.lifecycle_version;
  if (
    e.resource_type !== "conversation" ||
    typeof messageId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      messageId,
    ) ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    version > 2147483647
  )
    return false;
  return !!(await one(
    db,
    `select 1 from public.messages m join public.conversations c on c.id=m.conversation_id
      where m.id=$1 and m.conversation_id=$2 and m.status='released' and c.state='open' and c.lifecycle_version=$3 and c.kind=$4`,
    [messageId, e.resource_id, version, kind],
  ));
}
const escape = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
export async function processEvents(workClass?: NotificationWorkClass) {
  notificationWorkClassShape.optional().parse(workClass);
  const started = performance.now();
  let batches = 0;
  // Commit each bounded batch independently. A large audience must not hold
  // unrelated outbox locks, or keep local SMTP maintenance behind one long txn.
  while (batches < FANOUT_MAX_BATCHES_PER_CYCLE) {
    const worked = await transaction(async (db) => {
      const e = await one(
        db,
        "select * from private.outbox where queue_scope is null and processed_at is null and dead_lettered_at is null and next_attempt_at<=clock_timestamp() and ($1::text is null or private.notification_work_class(event_type)=$1) order by coalesce(fanout_updated_at,created_at),id for update skip locked limit 1",
        [workClass ?? null],
      );
      if (!e) return false;
      await fanoutEventBatch(db, [e]);
      return true;
    });
    if (!worked) break;
    batches++;
    if (performance.now() - started >= FANOUT_CYCLE_BUDGET_MS) break;
  }
  return batches;
}
// Internal transaction boundary: caller owns each outbox row lock. No network IO.
// Both local polling and SQS consumption use the same current-audience guards.
export async function fanoutEventBatch(
  db: DB,
  events: any[],
  emailQueue?: import("./email-queue-source.ts").EmailQueueSource,
) {
  for (const e of events) {
    await db.query("savepoint event_fanout");
    try {
      const def = definitions.get(e.event_type);
      if (!def)
        throw Object.assign(new Error("Missing event definition"), {
          code: "UNKNOWN_EVENT",
        });
      if (!(await releasedMessageAvailable(db, e))) {
        await db.query(
          "update private.outbox set processed_at=now(),error=null where id=$1",
          [e.id],
        );
        await db.query("release savepoint event_fanout");
        continue;
      }
      const addressInvite = invitationEventTypes.has(e.event_type)
        ? await invitationContext(db, e)
        : undefined;
      if (addressInvite)
        await db.query(
          "insert into private.deliveries(invitation_id,staff_invitation_id,invitation_event_id,channel) values($1,$2,$3,'email') on conflict do nothing",
          [
            addressInvite.invitation_id ?? null,
            addressInvite.staff_invitation_id ?? null,
            e.id,
          ],
        );
      const candidates = await rows<{ uid: string }>(
        db,
        `select distinct uid from unnest($1::uuid[]) as audience(uid)
          where uid is not null and ($2::uuid is null or uid>$2)
          order by uid limit $3`,
        [
          [
            ...e.recipient_ids,
            ...(addressInvite?.target_id ? [addressInvite.target_id] : []),
          ],
          e.fanout_after ?? null,
          FANOUT_RECIPIENT_BATCH_SIZE + 1,
        ],
      );
      const recipients = candidates
        .slice(0, FANOUT_RECIPIENT_BATCH_SIZE)
        .map((r) => r.uid);
      const complete = candidates.length <= FANOUT_RECIPIENT_BATCH_SIZE;
      const notificationIds: string[] = [];
      for (const uid of recipients) {
        const user = await one(
          db,
          "select * from public.profiles where id=$1",
          [uid],
        );
        if (!user) continue;
        if (
          e.event_type === "profile.updated" &&
          (e.resource_type !== "profile" ||
            e.resource_id !== uid ||
            e.actor_id !== uid)
        )
          continue;
        const student =
          studentEvents.has(e.event_type) ||
          e.resource_type === "student_profile_change"
            ? await studentNoticeContext(db, e, uid)
            : undefined;
        if (student === null) continue;
        const editorial =
          editorialEvents.has(e.event_type) ||
          e.resource_type === "editorial_change"
            ? await editorialNoticeContext(db, e, uid)
            : undefined;
        if (editorial === null) continue;
        const accountStatus = accountStatusEvents.has(e.event_type)
          ? await accountStatusContext(db, e, uid)
          : undefined;
        if (accountStatus === null) continue;
        const staffAccess =
          e.event_type === "staff.access_changed"
            ? await staffAccessNoticeContext(db, e, uid)
            : undefined;
        if (staffAccess === null) continue;
        const bankPayout = isBankPayoutNotice(e)
          ? await bankPayoutNoticeContext(db, e, uid)
          : undefined;
        if (bankPayout === null) continue;
        const transfer = transferEvents.has(e.event_type)
          ? await transferNoticeContext(db, e, uid)
          : undefined;
        if (transfer === null) continue;
        const connect = connectEvents.has(e.event_type)
          ? await connectNoticeContext(db, e, uid)
          : undefined;
        if (connect === null) continue;
        const contact =
          e.event_type === "support.contact_received"
            ? await contactNoticeContext(db, e, uid)
            : undefined;
        if (contact === null) continue;
        const supportCase =
          e.event_type === "support.response_overdue"
            ? await supportOverdueContext(db, e, uid)
            : guestMessageEvents.has(e.event_type)
              ? await guestMessageContext(db, e, uid)
              : supportCaseEvents.has(e.event_type)
                ? await supportCaseContext(db, e, uid)
                : undefined;
        if (supportCase === null) continue;
        const conversationLifecycle = conversationLifecycleEvents.has(
          e.event_type,
        )
          ? await conversationLifecycleContext(db, e, uid)
          : undefined;
        if (conversationLifecycle === null) continue;
        const conversationAccessNotice =
          e.event_type === "conversation.access_changed"
            ? await conversationAccessNoticeContext(db, e, uid)
            : undefined;
        if (conversationAccessNotice === null) continue;
        const caseDecision = isCaseDecisionEvent(e)
          ? await caseDecisionContext(db, e, uid)
          : undefined;
        if (caseDecision === null) continue;
        const fixturePublication = isFixturePublicationEvent(e)
          ? await fixturePublicationContext(db, e, uid)
          : undefined;
        if (fixturePublication === null) continue;
        if (
          isOperationsAlert(e.event_type) &&
          !(await canReceiveOperationsAlert(db, e, uid))
        )
          continue;
        const closure = closureEvents.has(e.event_type)
          ? await closureContext(db, e, uid)
          : undefined;
        const formerNotice =
          e.event_type === "auth.email_changed"
            ? await formerEmailContext(db, e.id, uid)
            : undefined;
        if (
          closure === null ||
          (user.account_state !== "active" && !closure && !formerNotice)
        )
          continue;
        const formerOnly = user.account_state !== "active" && !!formerNotice;
        if (
          def.category === "DISCOVERY" &&
          e.resource_type === "job" &&
          !fixturePublication &&
          !(await currentDiscoveryRecipient(db, e.resource_id, uid))
        )
          continue;
        const advertPayment =
          e.resource_type === "advert_order"
            ? await advertPaymentNotice(db, e, uid)
            : undefined;
        if (advertPayment === null) continue;
        const advertContext = scheduledAdvertTypes.has(e.event_type)
          ? await advertNotificationContext(db, e, uid)
          : undefined;
        if (advertContext === null) continue;
        const unfilled =
          e.event_type === unfilledReminderEvent
            ? await unfilledReminderContext(db, e, uid)
            : undefined;
        if (unfilled === null) continue;
        const registration =
          e.event_type === registrationEvent
            ? await registrationContext(db, e, uid)
            : undefined;
        if (registration === null) continue;
        if (
          e.resource_type === "conversation" &&
          (!user.is_admin ||
            /^message\.(fixture|booking|role|support)_released$/.test(
              e.event_type,
            )) &&
          !(await accessibleConversation(db, e.resource_id, uid))
        )
          continue;
        const inviteContext = invitationEventTypes.has(e.event_type)
          ? await invitationContext(db, e, uid)
          : undefined;
        if (inviteContext === null) continue;
        const deletion = deletionEvents.has(e.event_type)
          ? await deletionContext(db, e, uid)
          : undefined;
        if (deletion === null) continue;
        const accountExport =
          e.event_type === "account.export_ready"
            ? await exportContext(db, e, uid)
            : undefined;
        if (accountExport === null) continue;
        const ownership = ownershipEvents.has(e.event_type)
          ? await ownershipContext(db, e, uid)
          : undefined;
        if (ownership === null) continue;
        const payerContext = payerEventTypes.has(e.event_type)
          ? await payerNotificationContext(db, e, uid)
          : undefined;
        if (payerContext === null) continue;
        const bookingContext = scheduledBookingTypes.has(e.event_type)
          ? await scheduledBookingContext(db, e, uid)
          : undefined;
        if (bookingContext === null) continue;
        const cancellation = cancellationEvents.has(e.event_type)
          ? await cancellationContext(db, e, uid)
          : undefined;
        if (cancellation === null) continue;
        const refundRequest = refundRequestEvents.has(e.event_type)
          ? await refundRequestContext(db, e, uid)
          : undefined;
        if (refundRequest === null) continue;
        const recovery = isRecoveryNotification(e)
          ? await recoveryNotificationContext(db, e, uid)
          : undefined;
        if (recovery === null) continue;
        const chargeback = providerDeadlineEvents.has(e.event_type)
          ? await providerDeadlineContext(db, e, uid)
          : balanceEvents.has(e.event_type)
            ? await balanceContext(db, e, uid)
            : chargebackEvents.has(e.event_type)
              ? await chargebackContext(db, e, uid)
              : undefined;
        if (chargeback === null) continue;
        const securityActivity = securityActivityEvents.has(e.event_type)
          ? await securityActivityContext(db, e, uid)
          : undefined;
        if (securityActivity === null) continue;
        const details = detailEvents.has(e.event_type)
          ? await bookingDetailNoticeContext(db, e, uid)
          : undefined;
        if (details === null) continue;
        const reschedule = rescheduleEvents.has(e.event_type)
          ? await rescheduleContext(db, e, uid)
          : undefined;
        if (reschedule === null) continue;
        const incident =
          e.resource_type === "operational_incident"
            ? await incidentContext(db, e, uid)
            : undefined;
        if (incident === null) continue;
        const cleanup = cleanupEvents.has(e.event_type)
          ? await cleanupContext(db, e, uid)
          : undefined;
        if (cleanup === null) continue;
        const caseFile = caseFileEvents.has(e.event_type)
          ? await caseFileContext(db, e, uid)
          : undefined;
        if (caseFile === null) continue;
        const caseEvidence = caseEvidenceEvents.has(e.event_type)
          ? await caseEvidenceContext(db, e, uid)
          : undefined;
        if (caseEvidence === null) continue;
        const information = informationEvents.has(e.event_type)
          ? await informationContext(db, e, uid)
          : undefined;
        if (information === null) continue;
        const credentialAccess =
          e.resource_type === "credential"
            ? await credentialAudience(db, e, uid)
            : undefined;
        if (credentialAccess === null) continue;
        const credentialContext = scheduledCredentialTypes.has(e.event_type)
          ? await scheduledCredentialContext(db, e, uid)
          : undefined;
        if (credentialContext === null) continue;
        const replacement = replacementEvents.has(e.event_type)
          ? await replacementNotificationContext(db, e, uid)
          : undefined;
        if (replacement === null) continue;
        const report = reportEvents.has(e.event_type)
          ? await reportContext(db, e, uid)
          : undefined;
        if (report === null) continue;
        const bookingRisk = bookingEligibilityEvents.has(e.event_type)
          ? await bookingEligibilityContext(db, e, uid)
          : undefined;
        if (bookingRisk === null) continue;
        const eligibility = credentialTransitionEvents.has(e.event_type)
          ? await credentialTransitionContext(db, e, uid)
          : undefined;
        if (eligibility === null) continue;
        const finance = isFinanceNotice(e)
          ? await financeNoticeContext(db, e, uid)
          : undefined;
        if (finance === null) continue;
        const flag = flagEvents.has(e.event_type)
          ? await flagNoticeContext(db, e, uid)
          : undefined;
        if (flag === null) continue;
        const badge = badgeEvents.has(e.event_type)
          ? await badgeNoticeContext(db, e, uid)
          : undefined;
        if (badge === null) continue;
        const route =
          student?.href ??
          editorial?.href ??
          accountStatus?.href ??
          flag?.href ??
          badge?.href ??
          securityActivity?.href ??
          finance?.href ??
          staffAccess?.href ??
          bankPayout?.href ??
          transfer?.href ??
          connect?.href ??
          supportCase?.href ??
          contact?.href ??
          conversationLifecycle?.href ??
          conversationAccessNotice?.href ??
          caseDecision?.href ??
          fixturePublication?.href ??
          bookingRisk?.href ??
          eligibility?.href ??
          report?.href ??
          replacement?.href ??
          closure?.href ??
          deletion?.href ??
          accountExport?.href ??
          ownership?.href ??
          advertPayment?.href ??
          advertContext?.href ??
          unfilled?.href ??
          registration?.href ??
          cancellation?.href ??
          refundRequest?.href ??
          recovery?.href ??
          chargeback?.href ??
          details?.href ??
          reschedule?.href ??
          incident?.href ??
          cleanup?.href ??
          caseFile?.href ??
          caseEvidence?.href ??
          information?.href ??
          credentialContext?.href ??
          credentialAccess?.href ??
          inviteContext?.href ??
          payerContext?.href ??
          (["auth.session_revoked", "auth.suspicious_session"].includes(
            e.event_type,
          )
            ? "/settings"
            : e.resource_type === "job"
              ? `/jobs/${e.resource_id}`
              : e.resource_type === "booking"
                ? `/bookings/${e.resource_id}`
                : e.resource_type === "conversation"
                  ? `/messages?thread=${e.resource_id}${/^message\.(fixture|booking|support)_released$/.test(e.event_type) && typeof e.metadata.message_id === "string" && /^[0-9a-f-]{36}$/i.test(e.metadata.message_id) ? `&message=${e.metadata.message_id}` : ""}`
                  : ["credential", "profile"].includes(e.resource_type)
                    ? "/profile"
                    : e.resource_type === "case"
                      ? "/bookings"
                      : e.resource_type === "organisation"
                        ? "/organisation"
                        : e.resource_type === "operations"
                          ? "/admin"
                          : "/dashboard");
        const note = await one(
          db,
          `insert into public.notifications(event_id,user_id,title,body,href,category) values($1,$2,$3,$4,$5,$6) on conflict(event_id,user_id) do update set event_id=excluded.event_id returning id`,
          [
            e.id,
            uid,
            bankPayout?.title ?? incident?.title ?? def.email_subject,
            student?.body ||
              editorial?.body ||
              accountStatus?.body ||
              flag?.body ||
              badge?.body ||
              securityActivity?.body ||
              finance?.body ||
              staffAccess?.body ||
              bankPayout?.body ||
              transfer?.body ||
              connect?.body ||
              supportCase?.body ||
              contact?.body ||
              conversationLifecycle?.body ||
              conversationAccessNotice?.body ||
              caseDecision?.body ||
              fixturePublication?.body ||
              bookingRisk?.body ||
              eligibility?.body ||
              report?.body ||
              replacement?.body ||
              closure?.body ||
              deletion?.body ||
              accountExport?.body ||
              ownership?.body ||
              advertPayment?.body ||
              advertContext?.body ||
              unfilled?.body ||
              registration?.body ||
              cancellation?.body ||
              refundRequest?.body ||
              recovery?.body ||
              chargeback?.body ||
              details?.body ||
              reschedule?.body ||
              incident?.body ||
              cleanup?.body ||
              caseFile?.body ||
              caseEvidence?.body ||
              information?.body ||
              credentialContext?.body ||
              inviteContext?.body ||
              payerContext?.body ||
              bookingContext?.body ||
              (e.event_type === "auth.suspicious_session"
                ? "A valid password check followed repeated unsuccessful checks on your account. This can happen after mistyped passwords and does not confirm unauthorised access. Review your sign-ins in account settings. If you do not recognise this activity, reset your password and contact support."
                : e.event_type === "auth.session_revoked"
                  ? "One of your account sign-ins was ended after password confirmation. Review your active sign-ins in account settings. If you did not do this, reset your password and contact support."
                  : "Open your secure dashboard to view the details and next steps."),
            route,
            def.category,
          ],
        );
        const optional = ["DISCOVERY", "OPTIONAL"].includes(def.category);
        notificationIds.push(note!.id);
        const muted =
          (optional && !user.notifications.discovery) ||
          (def.category === "MESSAGE" && !user.notifications.messages);
        if ((!inviteContext || uid !== inviteContext.target_id) && !formerOnly)
          await db.query(
            `insert into private.deliveries(notification_id,user_id,channel,status,error) values($1,$2,'email',$3,$4) on conflict do nothing`,
            [
              note!.id,
              uid,
              muted ? "suppressed" : "queued",
              muted ? "Disabled in notification preferences" : null,
            ],
          );
        if (def.channels.includes("push") && !formerOnly)
          await db.query(
            `insert into private.deliveries(notification_id,user_id,channel,status,error) values($1,$2,'push','unsupported','Native provider credentials and device permission are not configured in the local environment') on conflict do nothing`,
            [note!.id, uid],
          );
        if (e.event_type === "auth.email_changed")
          await db.query(
            `insert into private.deliveries(notification_id,user_id,channel,delivery_role,status,error)
             select $1,$2,'email','former_email',
               case when former_email is not null and expires_at>clock_timestamp() then 'queued' else 'suppressed' end,
               case when former_email is not null and expires_at>clock_timestamp() then null else 'Former email security notice expired' end
             from private.email_change_notices where event_id=$3 and user_id=$2 on conflict do nothing`,
            [note!.id, uid, e.id],
          );
      }
      if (emailQueue)
        await bindFanoutEmailQueue(db, e.id, emailQueue, notificationIds);
      await db.query(
        `update private.outbox set processed_at=case when $2 then clock_timestamp() else null end,
          attempts=attempts+1,fanout_batches=fanout_batches+1,fanout_after=coalesce($3,fanout_after),
          fanout_failures=0,fanout_updated_at=clock_timestamp(),error=null where id=$1`,
        [e.id, complete, recipients.at(-1) ?? null],
      );
      await db.query("release savepoint event_fanout");
    } catch (error: any) {
      // Roll back this event's partial fanout while retaining its lock.
      // One malformed event must not stop notifications for other users.
      await db.query("rollback to savepoint event_fanout");
      await db.query("release savepoint event_fanout");
      const failures = e.fanout_failures ?? 0;
      const dead = failures >= 5;
      const code =
        error.code === "UNKNOWN_EVENT" ? "UNKNOWN_EVENT" : "FANOUT_FAILED";
      await db.query(
        "update private.outbox set attempts=attempts+1,fanout_failures=least(fanout_failures+1,6),error=$2,next_attempt_at=clock_timestamp()+($3 * interval '1 second'),dead_lettered_at=case when $4 then clock_timestamp() else null end where id=$1",
        [e.id, code, Math.min(3600, 30 * 2 ** failures), dead],
      );
      if (dead && !isOperationsAlert(e.event_type))
        await emit(
          db,
          "ops.delivery_dead_letter",
          "operations",
          e.id,
          null,
          await admins(db),
          { stage: "event_fanout" },
        );
    }
  }
}

async function currentDiscoveryRecipient(db: DB, jobId: string, uid: string) {
  const j = await one(
    db,
    `select * from public.jobs where id=$1 and status='open' and removed_at is null
    and (case when cover_type='fixture' then arrival_at else application_deadline end)>clock_timestamp()`,
    [jobId],
  );
  if (!j) return false;
  const { matching } = await import("./domain.ts");
  return (await matching(db, j, uid)).includes(uid);
}

export async function canReceive(
  db: DB,
  d: any,
  channel: "email" | "push" = "email",
) {
  const e = await one(db, "select * from private.outbox where id=$1", [
    d.event_id,
  ]);
  if (!e) return false;
  if (
    e.event_type === "profile.updated" &&
    (e.resource_type !== "profile" ||
      e.resource_id !== d.user_id ||
      e.actor_id !== d.user_id ||
      !e.recipient_ids.includes(d.user_id))
  )
    return false;
  if (isFinanceNotice(e) && !(await financeNoticeContext(db, e, d.user_id)))
    return false;
  if (
    isOperationsAlert(e.event_type) &&
    !(await canReceiveOperationsAlert(db, e, d.user_id))
  )
    return false;
  if (!(await releasedMessageAvailable(db, e))) return false;
  if (d.delivery_role === "former_email") {
    const context =
      channel === "email" && (await formerEmailContext(db, e.id, d.user_id));
    if (!context || context.email !== d.email) return false;
  }
  if (
    d.account_state &&
    d.account_state !== "active" &&
    !closureEvents.has(e.event_type) &&
    d.delivery_role !== "former_email"
  )
    return false;
  if (
    channel === "email" &&
    (await one(
      db,
      "select 1 from private.email_suppressions where lower(email)=lower($1)",
      [d.email],
    ))
  )
    return false;
  if (
    channel === "email" &&
    e.resource_type === "conversation" &&
    d.category === "MESSAGE" &&
    (await one(
      db,
      "select 1 from public.conversation_members where conversation_id=$1 and user_id=$2 and email_muted",
      [e.resource_id, d.user_id],
    ))
  )
    return false;
  if (
    studentEvents.has(e.event_type) ||
    e.resource_type === "student_profile_change"
  )
    return !!(await studentNoticeContext(db, e, d.user_id));
  if (
    editorialEvents.has(e.event_type) ||
    e.resource_type === "editorial_change"
  )
    return !!(await editorialNoticeContext(db, e, d.user_id));
  if (accountStatusEvents.has(e.event_type))
    return !!(await accountStatusContext(db, e, d.user_id));
  if (e.event_type === "staff.access_changed")
    return !!(await staffAccessNoticeContext(db, e, d.user_id));
  if (isBankPayoutNotice(e))
    return !!(await bankPayoutNoticeContext(db, e, d.user_id));
  if (transferEvents.has(e.event_type))
    return !!(await transferNoticeContext(db, e, d.user_id));
  if (connectEvents.has(e.event_type))
    return !!(await connectNoticeContext(db, e, d.user_id));
  if (conversationLifecycleEvents.has(e.event_type))
    return !!(await conversationLifecycleContext(db, e, d.user_id));
  if (e.event_type === "support.response_overdue")
    return !!(await supportOverdueContext(db, e, d.user_id));
  if (guestMessageEvents.has(e.event_type))
    return !!(await guestMessageContext(db, e, d.user_id));
  if (supportCaseEvents.has(e.event_type))
    return !!(await supportCaseContext(db, e, d.user_id));
  if (e.event_type === "support.contact_received")
    return !!(await contactNoticeContext(db, e, d.user_id));
  if (e.event_type === "conversation.access_changed")
    return !!(await conversationAccessNoticeContext(db, e, d.user_id));
  if (
    e.resource_type === "conversation" &&
    /^message\.(fixture|booking|role|support)_released$/.test(e.event_type)
  )
    return !!(await accessibleConversation(db, e.resource_id, d.user_id));
  if (isCaseDecisionEvent(e))
    return !!(await caseDecisionContext(db, e, d.user_id));
  if (isFixturePublicationEvent(e))
    return !!(await fixturePublicationContext(db, e, d.user_id));
  if (reportEvents.has(e.event_type))
    return !!(await reportContext(db, e, d.user_id));
  if (replacementEvents.has(e.event_type))
    return !!(await replacementNotificationContext(db, e, d.user_id));
  if (closureEvents.has(e.event_type))
    return !!(await closureContext(db, e, d.user_id));
  if (deletionEvents.has(e.event_type))
    return !!(await deletionContext(db, e, d.user_id));
  if (e.event_type === "account.export_ready")
    return !!(await exportContext(db, e, d.user_id));
  if (ownershipEvents.has(e.event_type))
    return !!(await ownershipContext(db, e, d.user_id));
  if (invitationEventTypes.has(e.event_type))
    return !!(await invitationContext(
      db,
      e,
      d.invitation_id || d.staff_invitation_id ? undefined : d.user_id,
    ));
  if (e.resource_type === "advert_order")
    return !!(await advertPaymentNotice(db, e, d.user_id));
  if (flagEvents.has(e.event_type))
    return !!(await flagNoticeContext(db, e, d.user_id));
  if (badgeEvents.has(e.event_type))
    return !!(await badgeNoticeContext(db, e, d.user_id));
  if (scheduledAdvertTypes.has(e.event_type))
    return !!(await advertNotificationContext(db, e, d.user_id));
  if (e.event_type === unfilledReminderEvent)
    return !!(await unfilledReminderContext(db, e, d.user_id));
  if (e.event_type === registrationEvent)
    return !!(await registrationContext(db, e, d.user_id));
  if (payerEventTypes.has(e.event_type))
    return !!(await payerNotificationContext(db, e, d.user_id));
  if (cancellationEvents.has(e.event_type))
    return !!(await cancellationContext(db, e, d.user_id));
  if (refundRequestEvents.has(e.event_type))
    return !!(await refundRequestContext(db, e, d.user_id));
  if (isRecoveryNotification(e))
    return !!(await recoveryNotificationContext(db, e, d.user_id));
  if (providerDeadlineEvents.has(e.event_type))
    return !!(await providerDeadlineContext(db, e, d.user_id));
  if (balanceEvents.has(e.event_type))
    return !!(await balanceContext(db, e, d.user_id));
  if (chargebackEvents.has(e.event_type))
    return !!(await chargebackContext(db, e, d.user_id));
  if (securityActivityEvents.has(e.event_type))
    return !!(await securityActivityContext(db, e, d.user_id));
  if (detailEvents.has(e.event_type))
    return !!(await bookingDetailNoticeContext(db, e, d.user_id));
  if (rescheduleEvents.has(e.event_type))
    return !!(await rescheduleContext(db, e, d.user_id));
  if (e.resource_type === "operational_incident")
    return !!(await incidentContext(db, e, d.user_id));
  if (cleanupEvents.has(e.event_type))
    return !!(await cleanupContext(db, e, d.user_id));
  if (caseFileEvents.has(e.event_type))
    return !!(await caseFileContext(db, e, d.user_id));
  if (caseEvidenceEvents.has(e.event_type))
    return !!(await caseEvidenceContext(db, e, d.user_id));
  if (informationEvents.has(e.event_type))
    return !!(await informationContext(db, e, d.user_id));
  if (bookingEligibilityEvents.has(e.event_type))
    return !!(await bookingEligibilityContext(db, e, d.user_id));
  if (credentialTransitionEvents.has(e.event_type))
    return !!(await credentialTransitionContext(db, e, d.user_id));
  if (scheduledCredentialTypes.has(e.event_type))
    return !!(await scheduledCredentialContext(db, e, d.user_id));
  if (scheduledBookingTypes.has(e.event_type))
    return !!(await scheduledBookingContext(db, e, d.user_id));
  if (e.resource_type === "credential")
    return !!(await credentialAudience(db, e, d.user_id));
  if (e.metadata.schedule_version) {
    const b = await one(
      db,
      "select status,schedule_version from public.bookings where id=$1",
      [e.resource_id],
    );
    if (
      !b ||
      b.schedule_version !== e.metadata.schedule_version ||
      !["confirmed", "awaiting_completion"].includes(b.status)
    )
      return false;
  }
  if (isFinanceNotice(e))
    return !!(await financeNoticeContext(db, e, d.user_id));
  if (e.resource_type === "job" && d.category === "DISCOVERY")
    return (
      e.recipient_ids.includes(d.user_id) &&
      (await currentDiscoveryRecipient(db, e.resource_id, d.user_id))
    );
  if (d.is_admin) return true;
  if (e.resource_type === "conversation")
    return !!(await accessibleConversation(db, e.resource_id, d.user_id));
  if (e.resource_type === "booking")
    return !!(await one(
      db,
      `select 1 from public.bookings b join public.jobs j on j.id=b.job_id where b.id=$1 and ($2 in(b.requester_id,b.practitioner_id,b.payer_id) or exists(select 1 from public.memberships m where m.organisation_id=j.organisation_id and m.user_id=$2 and m.role in ('owner','manager')))`,
      [e.resource_id, d.user_id],
    ));
  if (e.resource_type === "job") {
    const j = await one(db, "select * from public.jobs where id=$1", [
      e.resource_id,
    ]);
    if (!j) return false;
    const { jobManagers } = await import("./domain.ts");
    if ((await jobManagers(db, j)).includes(d.user_id)) return true;
    return !!(await one(
      db,
      "select 1 from public.quotes where job_id=$1 and practitioner_id=$2 union select 1 from public.applications where job_id=$1 and practitioner_id=$2",
      [j.id, d.user_id],
    ));
  }
  return e.recipient_ids.includes(d.user_id);
}
export type EmailClaim = { id: string; attempts: number; claim_token: string };
const LEASE_SECONDS = 60;

export async function claimNextEmail(
  deliveryId?: string,
  provider: "mailpit" | "ses" | "smtp" = "mailpit",
  workClass?: NotificationWorkClass,
): Promise<EmailClaim | null> {
  notificationWorkClassShape.optional().parse(workClass);
  return transaction(async (db) => {
    const d = await one(
      db,
      "select d.id from private.deliveries d where channel='email' and email_queue_scope is null and status='queued' and next_attempt_at<=clock_timestamp() and ($1::uuid is null or d.id=$1) and (email_provider is null or email_provider=$2) and ($3::text is null or exists(select 1 from private.outbox o where o.id=coalesce(d.invitation_event_id,(select n.event_id from public.notifications n where n.id=d.notification_id)) and private.notification_work_class(o.event_type)=$3)) order by created_at,d.id for update of d skip locked limit 1",
      [deliveryId || null, provider, workClass ?? null],
    );
    if (!d) return null;
    return claimLockedEmail(db, d.id);
  });
}

// Caller must hold the delivery row lock and validate ownership/due state.
export async function claimLockedEmail(
  db: DB,
  id: string,
): Promise<EmailClaim> {
  return (await one<EmailClaim>(
    db,
    "update private.deliveries set status='sending',attempts=attempts+1,claim_token=$2,claimed_at=clock_timestamp(),lease_expires_at=clock_timestamp()+($3*interval '1 second'),smtp_started_at=null,smtp_message_id=null,smtp_recipient=null,smtp_content_hash=null,email_attempt_token=null,email_feedback_status=null,email_feedback_at=null,provider_id=null where id=$1 returning id,attempts-email_capacity_deferrals as attempts,claim_token",
    [id, randomUUID(), LEASE_SECONDS],
  ))!;
}

async function emailDeliveryIncident(
  db: DB,
  deliveryId: string,
  status: string,
) {
  const source = await one(
    db,
    "select o.event_type from private.deliveries d left join public.notifications n on n.id=d.notification_id join private.outbox o on o.id=coalesce(n.event_id,d.invitation_event_id) where d.id=$1",
    [deliveryId],
  );
  // An incident-email failure must not generate another incident email forever.
  if (source && !isOperationsAlert(source.event_type))
    await emit(
      db,
      "ops.delivery_dead_letter",
      "operations",
      deliveryId,
      null,
      await admins(db),
      { stage: "email", status },
    );
}

export async function recoverExpiredEmailClaims(
  queueScope?: string,
  localOnly = false,
  providerFilter?: "smtp",
) {
  return transaction(async (db) => {
    const expired = await rows(
      db,
      "select * from private.deliveries where channel='email' and status='sending' and lease_expires_at<=clock_timestamp() and ($1::text is null or (email_provider='ses' and email_queue_scope=$1)) and (not $2::boolean or (email_queue_scope is null and coalesce(email_provider,'mailpit')='mailpit')) and ($3::text is null or email_provider=$3) order by lease_expires_at for update skip locked limit 40",
      [queueScope ?? null, localOnly, providerFilter ?? null],
    );
    for (const d of expired) {
      const status = d.smtp_started_at
        ? "ambiguous"
        : d.attempts - d.email_capacity_deferrals >= 6
          ? "failed"
          : "queued";
      await db.query(
        "update private.deliveries set status=$2,claim_token=null,lease_expires_at=null,error=$3,next_attempt_at=clock_timestamp()+($4*interval '1 second') where id=$1",
        [
          d.id,
          status,
          d.email_provider === "ses"
            ? d.smtp_started_at
              ? "Worker lease expired after SES send started; reconcile provider evidence before retry"
              : "Worker lease expired before SES send"
            : d.smtp_started_at
              ? "Worker lease expired after SMTP started; reconcile before retry"
              : "Worker lease expired before SMTP",
          Math.min(
            3600,
            30 * 2 ** Math.max(0, d.attempts - d.email_capacity_deferrals - 1),
          ),
        ],
      );
      if (status !== "queued") await emailDeliveryIncident(db, d.id, status);
    }
    return expired.length;
  });
}

async function finishEmailClaim(
  claimed: EmailClaim,
  status: string,
  error: string | null,
  providerId: string | null,
  beforeSMTP = false,
  providerBlocked = false,
) {
  return transaction(async (db) => {
    const delivery = await one(
      db,
      "select id from private.deliveries where id=$1 for update",
      [claimed.id],
    );
    if (!delivery) return;
    if (
      providerId &&
      !(await bindSesResponse(db, claimed.id, claimed.claim_token, providerId))
    )
      return;
    const changed = await one(
      db,
      "update private.deliveries set status=$3,claim_token=null,lease_expires_at=null,error=$4,provider_id=$5,next_attempt_at=clock_timestamp()+($6*interval '1 second') where id=$1 and claim_token=$2 and status='sending' and lease_expires_at>clock_timestamp() and (not $7::boolean or smtp_started_at is null) returning id",
      [
        claimed.id,
        claimed.claim_token,
        status,
        error,
        providerId,
        Math.min(3600, 30 * 2 ** Math.max(0, claimed.attempts - 1)),
        beforeSMTP,
      ],
    );
    if (changed && (status === "accepted" || providerBlocked))
      await recordEmailProviderOutcome(
        db,
        claimed.id,
        claimed.claim_token,
        providerBlocked ? "blocked" : "accepted",
      );
    if (changed && ["failed", "ambiguous"].includes(status))
      await emailDeliveryIncident(db, claimed.id, status);
  });
}

export async function deliverEmails(workClass?: NotificationWorkClass) {
  // Only local Mailpit is allowed. No internet SMTP destination is configurable.
  const transport = nodemailer.createTransport({
    host: "127.0.0.1",
    port: Number(process.env.LOCAL_SMTP_PORT || 55425),
    secure: false,
    ignoreTLS: true,
    connectionTimeout: 4000,
    greetingTimeout: 4000,
    socketTimeout: 5000,
  });
  let claimed = 0;
  for (; claimed < 20; claimed++) {
    const delivery = await claimNextEmail(undefined, "mailpit", workClass);
    if (!delivery) break;
    await deliverClaimedEmail(delivery, async (mail) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // A deadline bounds worker waiting. It does not prove SMTP rejection:
        // in-flight transport may still settle, so timeout remains ambiguous.
        return await Promise.race([
          transport.sendMail(mail),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  Object.assign(new Error("SMTP deadline exceeded"), {
                    code: "ETIMEDOUT",
                  }),
                ),
              30000,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    });
  }
  return claimed;
}

// Internal worker boundary. Functions retain the local SMTP test contract;
// typed transports bind a provider identity before their first attempt.
// No HTTP route accepts a transport or a provider configuration.
export async function deliverClaimedEmail(
  claimed: EmailClaim,
  sender:
    | ((mail: SendMailOptions) => Promise<{ messageId: string }>)
    | EmailTransport,
) {
  const transport: EmailTransport =
    typeof sender === "function"
      ? { kind: "mailpit", scope: "local", send: sender }
      : sender;
  const attempt = {
    deliveryId: claimed.id,
    claimToken: claimed.claim_token,
    ...(transport.kind === "smtp" ? { smtpPurpose: "catalog" as const } : {}),
  };
  let sendStarted = false;
  try {
    const current = await one(
      pool,
      "select id,email_provider,email_provider_scope from private.deliveries where id=$1 and claim_token=$2 and channel='email' and status='sending' and lease_expires_at>clock_timestamp() and smtp_started_at is null",
      [claimed.id, claimed.claim_token],
    );
    if (!current) return;
    if (
      !["mailpit", "ses", "smtp"].includes(transport.kind) ||
      !transport.scope ||
      transport.scope.length > 1024 ||
      (current.email_provider !== null &&
        (current.email_provider !== transport.kind ||
          current.email_provider_scope !== transport.scope))
    )
      throw new EmailTransportError("permanent");
    const binding = await one(
      pool,
      "update private.deliveries set email_provider=$3,email_provider_scope=$4 where id=$1 and claim_token=$2 and status='sending' and lease_expires_at>clock_timestamp() and smtp_started_at is null and (email_provider is null or (email_provider=$3 and email_provider_scope=$4)) returning id",
      [claimed.id, claimed.claim_token, transport.kind, transport.scope],
    );
    if (!binding) return;
    await transport.prepare?.(attempt);
    // Refresh recipient, preferences and current resource access after provider
    // identity IO, before recording the irreversible send boundary.
    const d = await one(
      pool,
      `select d.*,coalesce(n.event_id,d.invitation_event_id) event_id,n.title,n.body,n.href,n.category,p.email,p.notifications,p.is_admin,p.verification_status,p.account_state from private.deliveries d left join public.notifications n on n.id=d.notification_id left join public.profiles p on p.id=d.user_id where d.id=$1 and d.claim_token=$2 and d.status='sending' and d.lease_expires_at>clock_timestamp() and d.smtp_started_at is null`,
      [claimed.id, claimed.claim_token],
    );
    if (!d) return;
    let capturedDestination =
      d.delivery_role === "former_email" ||
      !!d.invitation_id ||
      !!d.staff_invitation_id;
    if (d.delivery_role === "former_email") {
      const context = await formerEmailContext(pool, d.event_id, d.user_id);
      if (!context) {
        await finishEmailClaim(
          claimed,
          "suppressed",
          "Former email security notice expired",
          null,
          true,
        );
        return;
      }
      Object.assign(d, context);
    }
    if (d.invitation_id || d.staff_invitation_id) {
      const e = await one(pool, "select * from private.outbox where id=$1", [
        d.invitation_event_id,
      ]);
      const context = e && (await invitationContext(pool, e));
      if (
        !context ||
        (context.invitation_id ?? null) !== d.invitation_id ||
        (context.staff_invitation_id ?? null) !== d.staff_invitation_id
      ) {
        await finishEmailClaim(
          claimed,
          "suppressed",
          "Invitation state or recipient changed",
          null,
          true,
        );
        return;
      }
      Object.assign(d, {
        email: context.email,
        title: definitions.get(e.event_type)?.email_subject,
        body: context.body,
        href: context.href,
        category: "SERVICE",
        notifications: {},
        is_admin: false,
      });
    }
    const closureEvent = await one(
      pool,
      "select * from private.outbox where id=$1",
      [d.event_id],
    );
    if (closureEvent && closureEvents.has(closureEvent.event_type)) {
      const ctx = await closureContext(pool, closureEvent, d.user_id);
      if (!ctx) {
        await finishEmailClaim(
          claimed,
          "suppressed",
          "Closure state or recipient changed",
          null,
          true,
        );
        return;
      }
      if (ctx.email) capturedDestination = true;
      Object.assign(d, {
        body: ctx.body,
        href: ctx.href,
        email: ctx.email ?? d.email,
        link_label:
          ctx.href === "/support" ? "Contact support" : "Open your dashboard",
      });
    }
    const categoryMuted =
      (["DISCOVERY", "OPTIONAL"].includes(d.category) &&
        !d.notifications.discovery) ||
      (d.category === "MESSAGE" && !d.notifications.messages);
    if (categoryMuted || !(await canReceive(pool, d))) {
      await finishEmailClaim(
        claimed,
        "suppressed",
        "Preference or current access changed",
        null,
        true,
      );
      return;
    }
    const href = webLink(d.href);
    const messageId = `${d.id}.${claimed.claim_token}@local.pitchsidephysio.test`;
    const text = `${d.title}\n\n${d.body}\n\n${href}\n\n${process.env.VERCEL === "1" ? "Staging" : "Local development"} message. No live booking or payment.`;
    const mail: SendMailOptions = {
      from: mailSender(),
      to: d.email,
      subject: d.title,
      messageId: `<${messageId}>`,
      text,
      html: `<div style="background:#f2f5f3;padding:32px;font-family:Arial,sans-serif"><div style="max-width:560px;margin:auto;background:white;border-radius:14px;padding:32px"><strong style="color:#176c47;font-size:22px">PITCHSIDE PHYSIO</strong><h1 style="font-size:24px">${escape(d.title)}</h1><p style="white-space:pre-line">${escape(d.body)}</p><a style="display:inline-block;background:#176c47;color:white;padding:14px 22px;border-radius:7px;text-decoration:none" href="${escape(href)}">${escape(d.link_label || "Open your dashboard")}</a><hr style="border:0;border-top:1px solid #ddd;margin-top:32px"><small>${process.env.VERCEL === "1" ? "Staging" : "Local development"} message. No live booking or payment.<br>Pitchside Physio · ${mailAddress()}</small></div></div>`,
    };
    const owned = await transaction(async (db) => {
      if (!capturedDestination) {
        // Serialize the profile destination with the durable send boundary.
        // Auth's identity trigger updates this same row. A preliminary read
        // cannot authorize an old mailbox after that change has committed.
        // Captured invitation/closure/former-address destinations keep their
        // dedicated receipt semantics instead of following the profile email.
        const profile = await one(
          db,
          "select email,notifications,is_admin,verification_status,account_state from public.profiles where id=$1 for share",
          [d.user_id],
        );
        if (!profile) return { recipient_unavailable: true };
        Object.assign(d, profile);
        const muted =
          (["DISCOVERY", "OPTIONAL"].includes(d.category) &&
            !d.notifications.discovery) ||
          (d.category === "MESSAGE" && !d.notifications.messages);
        if (muted || !(await canReceive(db, d)))
          return { recipient_unavailable: true };
        mail.to = d.email;
      }
      if (d.delivery_role === "former_email") {
        const current = await formerEmailContext(
          db,
          d.event_id,
          d.user_id,
          true,
        );
        if (!current || current.email !== d.email)
          return { notice_expired: true };
      }
      if (transport.kind === "smtp") {
        const route = process.env.VERCEL === "1"
          ? await one(db, "select private.catalog_smtp_allowed($1,$2,$3) allowed",
              [claimed.id, claimed.claim_token, transport.scope])
          : await one(db, "select private.current_smtp_route($1,$2,$3,$4) allowed",
              [d.notification_id, d.user_id, d.email, transport.scope]);
        if (!route?.allowed) return { recipient_unavailable: true };
      }
      if (transport.kind === "ses") {
        const capacity = await reserveNotificationEmailCapacity(db, attempt);
        if (capacity.outcome === "deferred") {
          // Commit the wait with no send boundary or charge. Never rewind the
          // generation: queue re-publication must mint a new immutable pointer.
          await db.query(
            "update private.deliveries set status='queued',email_capacity_deferrals=email_capacity_deferrals+1,claim_token=null,lease_expires_at=null,error=$3,next_attempt_at=$4 where id=$1 and claim_token=$2 and status='sending' and lease_expires_at>clock_timestamp() and smtp_started_at is null",
            [
              claimed.id,
              claimed.claim_token,
              `EMAIL_CAPACITY_${capacity.reason.toUpperCase()}`,
              capacity.retry_at,
            ],
          );
          return { capacity_deferred: true };
        }
        if (capacity.outcome !== "allowed") return;
      }
      const started = await one(
        db,
        "update private.deliveries set smtp_started_at=clock_timestamp(),lease_expires_at=clock_timestamp()+($3*interval '1 second'),smtp_message_id=$4,smtp_recipient=$5,smtp_content_hash=$6,email_attempt_token=case when email_provider='ses' then $2::uuid else null end where id=$1 and claim_token=$2 and status='sending' and lease_expires_at>clock_timestamp() and smtp_started_at is null returning id,smtp_started_at",
        [
          claimed.id,
          claimed.claim_token,
          LEASE_SECONDS,
          messageId,
          d.email,
          emailContentHash(d.title, text),
        ],
      );
      // Roll back admission too if the lease expired between reservation and
      // boundary. A committed charge must always accompany this boundary.
      if (!started) throw new EmailTransportError("retryable");
      if (transport.kind === "ses")
        await db.query(
          "insert into private.email_provider_attempts(id,delivery_id,provider_scope,recipient,content_hash,started_at) values($1,$2,$3,$4,$5,$6)",
          [
            claimed.claim_token,
            claimed.id,
            transport.scope,
            d.email.toLowerCase(),
            emailContentHash(d.title, text),
            started.smtp_started_at,
          ],
        );
      if (
        !(await one(
          db,
          "select id from private.deliveries where id=$1 and claim_token=$2 and lease_expires_at>clock_timestamp()",
          [claimed.id, claimed.claim_token],
        ))
      )
        throw new EmailTransportError("retryable");
      return started;
    });
    if (!owned) return;
    if (owned.capacity_deferred) return;
    if (owned.recipient_unavailable) {
      await finishEmailClaim(
        claimed,
        "suppressed",
        "Recipient identity, preference or current access changed",
        null,
        true,
      );
      return;
    }
    if (owned.notice_expired) {
      await finishEmailClaim(
        claimed,
        "suppressed",
        "Former email security notice expired",
        null,
        true,
      );
      return;
    }
    sendStarted = true;
    const result = await transport.send(mail, attempt);
    await finishEmailClaim(claimed, "accepted", null, result.messageId);
  } catch (err: any) {
    const explicit = err instanceof EmailTransportError ? err.outcome : null;
    const knownNotAccepted =
      !sendStarted ||
      explicit === "retryable" ||
      explicit === "permanent" ||
      (transport.kind === "mailpit" &&
        (["ECONNECTION", "EDNS", "EAUTH", "EENVELOPE"].includes(err.code) ||
          [421, 450, 451, 452, 550, 551, 552, 553, 554].includes(
            err.responseCode,
          )));
    const ambiguous = !knownNotAccepted;
    await finishEmailClaim(
      claimed,
      ambiguous
        ? "ambiguous"
        : explicit === "permanent" || claimed.attempts >= 6
          ? "failed"
          : "queued",
      explicit === "permanent"
        ? "Email provider configuration, binding or message rejected; review required"
        : transport.kind === "ses"
          ? !sendStarted
            ? "SES preflight unavailable before send"
            : ambiguous
              ? "SES acceptance uncertain; reconcile provider evidence before retry"
              : "SES explicitly throttled the request"
          : !sendStarted
            ? "Delivery preflight failed before SMTP"
            : ambiguous
              ? "SMTP acceptance uncertain; reconcile before retry"
              : "SMTP rejected or unavailable",
      null,
      !sendStarted,
      sendStarted &&
        transport.kind === "ses" &&
        err instanceof EmailTransportError &&
        err.providerHealth === "blocked",
    );
  }
}
export async function runWorker(workClass?: NotificationWorkClass) {
  // Local Mailpit maintenance has no authority over SES queue ownership.
  await recoverExpiredEmailClaims(undefined, true);
  await processEvents(workClass);
  await deliverEmails(workClass);
  const { processConfiguredSmtpEmail } = await import("./smtp-worker.ts");
  await processConfiguredSmtpEmail();
}
