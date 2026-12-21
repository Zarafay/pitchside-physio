"""Build planning contracts only. No email provider or production service is called."""
import json
import argparse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'output/planning'
OUT.mkdir(parents=True, exist_ok=True)

# event | recipients | privacy | category | subject | authoritative trigger / stale guard
GROUPS = {
'Accounts and security': '''
account.practitioner_registered|ADMIN_VERIFY|ADMIN|SERVICE|A new practitioner has registered|First verified practitioner account committed with unique receipt; active verified administrators only; recheck subject and recipient before dispatch
auth.verification_requested|AUTH_TARGET|SELF|AUTH|Verify your email|Auth issued a live verification challenge; stop at expiry or supersession
auth.password_reset_requested|AUTH_TARGET|SELF|AUTH|Reset your password|Auth issued a valid reset challenge; never reveal account existence in public API
auth.email_change_requested|AUTH_TARGET|SELF|AUTH|Confirm your email change|Auth supplies old/new-address challenges; separate destination-specific variants
auth.email_verified|SELF|SELF|SERVICE|Your email is verified|Authoritative Auth state confirms verification; once per verification version
auth.session_revoked|SELF|SELF|SECURITY|An account sign-in was ended|Owner password-confirmed session revocation committed atomically with receipt; no notice for absent or repeated target
auth.password_changed|SELF|SELF|SECURITY|Your password was changed|Authoritative credential change; no password or reset token in event
auth.email_changed|SECURITY_TARGETS|SELF|SECURITY|Your account email was changed|Verified old/new destination security notices; no booking details
auth.mfa_changed|SELF|SELF|SECURITY|Your account security settings changed|Confirmed MFA enrolment/removal; never include recovery codes
auth.suspicious_session|SELF|SELF|SECURITY|Review recent account activity|Risk engine creates one actionable incident; not every login failure
account.suspended|SELF,ADMIN_SUPPORT|SELF|SECURITY|Your account access has changed|Recorded suspension; notify affected bookings through separate scoped events
account.restored|SELF|SELF|SERVICE|Your account access was restored|Confirmed restoration; no automatic restoration of expired credentials
account.deletion_requested|SELF,ADMIN_SUPPORT|SELF|SERVICE|Account deletion request received|Authenticated deletion request accepted; account ownership verified
account.deletion_completed|SELF|SELF|SERVICE|Account deletion completed|Deletion workflow finished subject to retained records; send before contact erasure
account.export_ready|SELF|SELF|SERVICE|Your account export is ready|Private export ready; authenticated download; no export attachment in email
preferences.changed|SELF|SELF|SERVICE|Your notification preferences changed|Actual persisted preference change; one confirmation; no recursive event on delivery
profile.updated|SELF|SELF|SERVICE|Your profile was updated|Changed editable profile or private work preferences committed atomically; owner only; no biography or preference values in notification
profile.photo_updated|SELF|SELF|SERVICE|Your profile photo was updated|Sanitised photo committed atomically; owner only; no image bytes or identifying links in notification
profile.photo_removed|SELF|SELF|SERVICE|Your profile photo was removed|Persisted photo deleted atomically; no event for repeated removal; owner only
''',
'Organisations': '''
organisation.ownership_requested|MEMBER,ORG_OWNERS|SELF|SECURITY|Review a club ownership handover|Live source and target membership revisions; sole current owner; expiry and current recipient proof
organisation.ownership_accepted|MEMBER,ORG_OWNERS|SELF|SECURITY|A club ownership handover was accepted|Explicit target password confirmation; atomic role swap and receipt; original payer and poster unchanged
organisation.ownership_declined|MEMBER,ORG_OWNERS|SELF|SECURITY|A club ownership handover was declined|Target declined pending handover; no membership mutation; receipt to the two parties only
organisation.ownership_revoked|MEMBER,ORG_OWNERS|SELF|SECURITY|A club ownership handover was cancelled|Current owner cancellation or invalidated membership revision; stale action email suppressed
organisation.ownership_expired|MEMBER,ORG_OWNERS|SELF|SECURITY|A club ownership handover expired|Deadline elapsed without acceptance; no membership mutation; minimal receipt to the two parties
organisation.created|SELF|SELF|SERVICE|Your organisation workspace is ready|Organisation and owner membership committed together; creator-only receipt; no payment obligation transferred
organisation.invited|INVITEE|SELF|SERVICE|You have an organisation invitation|Valid invitation with expiry; never include unrelated organisation data
organisation.invite_accepted|ORG_OWNERS|SELF|SERVICE|An organisation invitation was accepted|Verified acceptance creates membership exactly once
organisation.role_changed|MEMBER,ORG_OWNERS|SELF|SECURITY|An organisation permission changed|Committed role change; recipient-specific minimal content
organisation.member_removed|MEMBER,ORG_OWNERS|SELF|SECURITY|Organisation access was removed|Self-only removal notice allowed; stop all queued organisation content for removed user
organisation.payer_changed|PAYER,ORG_OWNERS|SELF|SERVICE|Booking payment responsibility changed|Both authority and explicit payer acceptance recorded; no silent liability transfer
''',
'Verification and credentials': '''
student_profile.submitted|PRACTITIONER,ADMIN_VERIFY|SELF|SERVICE|Student information submitted|Current private revision submitted; owner receipt and verification task; no education details in email
student_profile.reviewed|PRACTITIONER|SELF|SERVICE|Student information reviewed|Current information review recorded; does not approve independent work
student_profile.more_information|PRACTITIONER|SELF|SERVICE|More student information is needed|Current clarification request recorded; private review note behind login
verification.submitted|PRACTITIONER,ADMIN_VERIFY|SELF|SERVICE|Verification submitted for review|Complete submission version committed; admin gets review task; applicant gets receipt
verification.more_information|PRACTITIONER|SELF|SERVICE|More information is needed for verification|Reviewer decision saved; sensitive explanation behind login
verification.approved|PRACTITIONER|SELF|SERVICE|Your eligible roles have been updated|Admin approval plus exact role restrictions; never claim unrestricted clinical approval
verification.rejected|PRACTITIONER,ADMIN_VERIFY|SELF|SERVICE|A verification review has an update|Decision recorded; alert owner and other verification administrators; private reasons only
verification.resubmitted|PRACTITIONER,ADMIN_VERIFY|SELF|SERVICE|Updated verification is ready for review|New evidence version; previous decision retained in audit
credential.expiry_reminder|PRACTITIONER,ADMIN_VERIFY|SELF|REMINDER|A credential needs renewal|Provisional configured 30/7/1-day windows; only current window, unchanged expiry and no approved scan-cleared replacement
credential.expired|PRACTITIONER,ADMIN_VERIFY|SELF|SERVICE|A required credential has expired|Expiry passed; relevant eligibility restricted in same transaction
credential.restored|PRACTITIONER|SELF|SERVICE|Your required credential evidence is current again|Previously approved required evidence becomes current again; current checks recomputed
eligibility.restricted|PRACTITIONER|SELF|SERVICE|Your eligibility for some roles changed|Approved rules evaluated; explain affected role classes privately
booking.eligibility_at_risk|BOOKING_MANAGERS,SELECTED_PRACTITIONER,ADMIN_SUPPORT,PAYER|BOOKING|URGENT|Action needed for upcoming cover|Booked practitioner fails event-date eligibility; no evidence or medical details to club
booking.eligibility_recovered|BOOKING_MANAGERS,SELECTED_PRACTITIONER,ADMIN_SUPPORT,PAYER|BOOKING|SERVICE|Eligibility checks for your cover now pass|Previously at-risk current booking passes live checks; unchanged practitioner and latest risk revision; never confirm payment, resolve cases or release payout
document.received|DOCUMENT_OWNER|SELF|SERVICE|Document received for a safety check|Private object and quarantine record committed; no reviewer download before clean scan
document.scan_failed|DOCUMENT_OWNER,ADMIN_VERIFY|SELF|SERVICE|A document safety check needs attention|Bounded scan failure; file remains quarantined until successful rescan
document.scan_retry_requested|DOCUMENT_OWNER,ADMIN_VERIFY|SELF|SERVICE|A document safety check will be retried|Authenticated MFA administrator retry of failed scan; cannot override blocked result
document.upload_rejected|DOCUMENT_OWNER,ADMIN_VERIFY|SELF|SERVICE|A document could not be accepted|Invalid file or failed scan; no unsafe document delivered to reviewer
''',
'Jobs and matching': '''
job.published|JOB_OWNER|FIXTURE_ANON|SERVICE|Your cover request is published|Publishing transaction committed; owner receives acknowledgement
job.match_found|MATCHED_PRACTITIONERS|FIXTURE_ANON|DISCOVERY|A matching pitchside opportunity is available|Recheck role eligibility, sport, radius/county, availability and open job at dispatch
job.materially_updated|ACTIVE_QUOTERS|FIXTURE_ANON|SERVICE|A cover request you quoted for changed|Material requirements/date/venue change version; quotes require reconfirmation where needed
job.closed|JOB_OWNER,ACTIVE_QUOTERS|FIXTURE_ANON|SERVICE|A cover request has closed|Close committed; obsolete checkout attempts reconciled before reallocation
job.expired_unfilled|JOB_OWNER,ADMIN_SUPPORT|FIXTURE_ANON|SERVICE|A cover request expired without a booking|Posting deadline passed and no valid booking
job.unfilled_reminder|JOB_OWNER|FIXTURE_ANON|REMINDER|Your fixture still needs cover|Configured lead-time threshold; job remains open and unfilled
job.reopened|JOB_OWNER|FIXTURE_ANON|SERVICE|Your cover request has reopened|New publication version; new matching fan-out deduped separately
job.removed_by_admin|JOB_OWNER,ACTIVE_QUOTERS|FIXTURE_ANON|SERVICE|A cover request is no longer available|Moderation removal committed; detailed reason visible to owner only
replacement.requested|REPLACEMENT_REQUESTER,ORIGINAL_BOOKING_MANAGERS|BOOKING|URGENT|Replacement cover has been requested|Authority and payer recorded; original booking remains separately governed
replacement.match_found|MATCHED_PRACTITIONERS|FIXTURE_ANON|DISCOVERY|A replacement-cover opportunity is available|New replacement job open; do not expose original practitioner identity
replacement.confirmed|ORIGINAL_BOOKING_MANAGERS,REPLACEMENT_REQUESTER|BOOKING|URGENT|Replacement cover is confirmed|New booking payment succeeded; original refund/obligations handled separately
''',
'Quotes': '''
quote.submitted|JOB_OWNER,QUOTE_AUTHOR|FIXTURE_ANON|SERVICE|A quote has been submitted|Valid quote committed; separate receipt and requester variants; no raw message in email
quote.amended|JOB_OWNER,QUOTE_AUTHOR|FIXTURE_ANON|SERVICE|A quote has been updated|New quote version before payment reservation; stale checkout cannot charge old amount
quote.withdrawn|JOB_OWNER,QUOTE_AUTHOR|FIXTURE_ANON|SERVICE|A quote was withdrawn|Withdrawal allowed by current state; release reservation only after reconciliation
quote.selected_awaiting_payment|JOB_OWNER,QUOTE_AUTHOR,PAYER|FIXTURE_ANON|SERVICE|Quote selected - payment still required|Selection and temporary reservation only; never say booked or reveal identity
quote.selection_expired|JOB_OWNER,QUOTE_AUTHOR,PAYER|FIXTURE_ANON|SERVICE|Quote selection expired without confirmation|Reservation expiry reconciled against provider; no success pending
quote.unsuccessful|OTHER_QUOTERS|FIXTURE_ANON|SERVICE|This fixture has been filled|Only after another booking is payment-confirmed; chosen identity stays hidden
quote.reconfirmation_needed|QUOTE_AUTHOR|FIXTURE_ANON|SERVICE|Please review your quote after a job change|Material job revision invalidated old offer; no silent acceptance of changed terms
''',
'Messaging': '''
message.fixture_released|THREAD_OTHER_MEMBERS|FIXTURE_ANON|MESSAGE|You have a new message about a fixture|Persisted and released message; prepayment free text passes human review or approved structured message
message.booking_released|THREAD_OTHER_MEMBERS|BOOKING|MESSAGE|You have a new booking message|Confirmed-booking thread; author and recipient still authorised
message.role_released|THREAD_OTHER_MEMBERS|ROLE|MESSAGE|You have a new role-application message|Named application thread private to applicant and authorised advertiser
message.support_released|THREAD_OTHER_MEMBERS|CASE|MESSAGE|You have a new support message|Participant-facing message explicitly published; never internal staff note
message.moderation_pending|MESSAGE_AUTHOR,ADMIN_MODERATION|SELF|SERVICE|Your message is awaiting review|Stored pending; no message content or notification to intended recipient yet
message.moderation_rejected|MESSAGE_AUTHOR|SELF|SERVICE|Your message needs changes|Moderation rejected; recipient never sees rejected body
message.reported|REPORTER,ADMIN_MODERATION|SELF|SERVICE|Message report received|Report persisted; report details private; accused gets separate scoped outcome if required
message.report_reviewing|REPORTER,ADMIN_MODERATION|SELF|SERVICE|Message report under review|Current report revision entered review; disinterested active staff and reporter only; no private evidence in notices
message.report_resolved|REPORTER,ADMIN_MODERATION|SELF|SERVICE|Message report review complete|Current report revision resolved; reporter and disinterested active staff receive generic outcome link
message.report_removed|MESSAGE_AUTHOR|SELF|SERVICE|Your message was removed|Atomic report decision hides released message; author only; no reporter identity or private report evidence
conversation.access_changed|AFFECTED_MEMBER|SELF|SERVICE|Conversation access has changed|Membership or case policy changed; invalidate queued content and live sessions
conversation.closed|THREAD_MEMBERS|CASE|SERVICE|A conversation has closed|Business close transition; retained read access follows case/booking policy
''',
'Bookings and disputes': '''
booking.confirmed|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|SERVICE|Your pitchside booking is confirmed|Verified payment success plus valid reservation, eligibility and booking commit
booking.details_proposed|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|URGENT|Review proposed booking details|Immutable private proposal; current other-party consent, bounded deadline and booking-version guards
booking.details_declined|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|SERVICE|Booking detail proposal declined|Recorded other-party decline; original details unchanged
booking.details_withdrawn|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|SERVICE|Booking detail proposal withdrawn|Proposer withdrew pending proposal; original details unchanged
booking.details_expired|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|SERVICE|Booking detail proposal expired|Deadline or booking/authority invalidation; generic private-history link
booking.details_changed|BOOKING_MANAGERS,SELECTED_PRACTITIONER|BOOKING|URGENT|Your booking details changed|Agreed material change; preserve original snapshot and revision history
booking.reminder|BOOKING_MANAGERS,SELECTED_PRACTITIONER|BOOKING|REMINDER|Reminder: upcoming pitchside fixture|Proposed 24h/2h before arrival; booking still confirmed; schedule version current
booking.completion_requested|BOOKING_COMPLETER|BOOKING|SERVICE|Please confirm that cover was provided|Event end passed; no active cancellation/dispute; not proof of service by itself
booking.completion_reminder|BOOKING_COMPLETER|BOOKING|REMINDER|Completion confirmation is still needed|Configured pending-completion window; no superseding confirmation/dispute
booking.completed|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|SERVICE|Fixture completion confirmed|Authorised completion transaction committed; do not claim payout arrived
booking.nonresponse_escalated|BOOKING_COMPLETER,SELECTED_PRACTITIONER,ADMIN_SUPPORT|BOOKING|URGENT|Completion confirmation needs review|Approved timeout reached; admin review default until auto-release terms approved
cancellation.requested|BOOKING_MANAGERS,SELECTED_PRACTITIONER,ADMIN_SUPPORT,PAYER|BOOKING|URGENT|A booking cancellation was requested|Recorded request with reason/time; not yet an executed refund
cancellation.decided|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|SERVICE|Your cancellation request has an outcome|Approved policy decision saved; finance details only in authorised payer view
booking.cancelled|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|URGENT|Your booking was cancelled|Booking transition committed; invalidate reminder schedule; refunds tracked separately
reschedule.proposed|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|URGENT|A new fixture date has been proposed|New date proposal recorded; old booking not silently moved
reschedule.accepted|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|SERVICE|Your fixture date change is confirmed|Both parties agree; fresh eligibility/availability check; schedule version increments
reschedule.declined|BOOKING_MANAGERS,SELECTED_PRACTITIONER,PAYER|BOOKING|SERVICE|The proposed date change was declined|Decision committed; explain original booking/cancellation options accurately
reschedule.expired|BOOKING_MANAGERS,SELECTED_PRACTITIONER|BOOKING|SERVICE|The date-change proposal expired|Deadline passed without agreement; no silent cancellation
noshow.reported|CASE_PARTIES,ADMIN_SUPPORT|CASE|URGENT|A fixture attendance issue was reported|Complaint recorded; neutral wording; no automatic finding of fault
dispute.opened|CASE_PARTIES,ADMIN_SUPPORT,ADMIN_FINANCE|CASE|URGENT|A booking issue is under review|Case committed and release interlock set where applicable
dispute.evidence_requested|EVIDENCE_RESPONDENT|CASE|SERVICE|Information is needed for your booking review|Case worker request with deadline; evidence accessed after login only
dispute.evidence_received|EVIDENCE_SUBMITTER,ADMIN_SUPPORT|CASE|SERVICE|Evidence received for review|Written response or scan-cleared evidence received privately; no automatic sharing with other party
dispute.evidence_withdrawn|EVIDENCE_RESPONDENT,ADMIN_SUPPORT|CASE|SERVICE|A booking-review information request was withdrawn|Current request withdrawn by support; no response or payment action required
dispute.file_received|DOCUMENT_OWNER|SELF|SERVICE|Supporting file received for a safety check|Private case file upload committed; addressed uploader only; historical receipt survives faster scan completion; current case/audience guards; no download before clean scan
dispute.file_ready|DOCUMENT_OWNER,ADMIN_SUPPORT|SELF|SERVICE|A private supporting file is ready for review|Current file revision has passed its bounded safety scan and integrity check; current uploader or administrator only; not a case or payment decision
dispute.file_blocked|DOCUMENT_OWNER,ADMIN_SUPPORT|SELF|SERVICE|A supporting file could not be accepted|Current case file revision is blocked by the safety scan; file remains unavailable; no private filename or contents in notice
dispute.file_failed|DOCUMENT_OWNER,ADMIN_SUPPORT|SELF|SERVICE|A supporting file needs attention|Current upload or bounded scan attempt failed; no false successful receipt; available next steps remain behind current-authority case access
dispute.file_retry_requested|DOCUMENT_OWNER,ADMIN_SUPPORT|SELF|SERVICE|A supporting file safety check was requested again|Current MFA administrator retried a failed uploaded file scan; historical retry receipt survives completion; current case/audience guards; blocked files cannot be overridden
dispute.resolved|CASE_PARTIES|CASE|SERVICE|Your booking review has an outcome|Authorised decision recorded; monetary operations reported via own events
dispute.deadline_reminder|EVIDENCE_RESPONDENT,ADMIN_SUPPORT|CASE|REMINDER|A booking review needs your attention|Case open; response outstanding; deadline version current
''',
'Payments and payouts': '''
payment.action_required|PAYER|SELF|SERVICE|Action is needed to complete your payment|Provider confirms customer action required; authenticated checkout return
payment.processing|PAYER|SELF|SERVICE|Your booking payment is processing|Provider reports asynchronous processing; do not confirm booking
payment.succeeded|PAYER|SELF|SERVICE|Payment received for your booking|Verified provider success and amount/currency match; receipt variant only
payment.failed|PAYER|SELF|SERVICE|Your booking payment was unsuccessful|Authoritative failed attempt; no debit/refund assertion without provider proof
payment.late_success_review|PAYER,ADMIN_FINANCE|SELF|URGENT|Your payment needs a booking review|Money received after stale reservation or failed eligibility; no automatic identity unlock
refund.requested|PAYER,ADMIN_FINANCE|SELF|SERVICE|Your refund request was received|Refund request recorded; not yet provider processed
refund.processing|PAYER|SELF|SERVICE|Your refund is being processed|Provider accepted refund; amount/fee breakdown available in finance view
refund.succeeded|PAYER|SELF|SERVICE|Your refund has been processed|Provider confirms succeeded; bank timing may vary
refund.failed|PAYER,ADMIN_FINANCE|SELF|URGENT|Your refund needs attention|Provider failure; retry/review case created
connect.action_required|PRACTITIONER|SELF|SERVICE|Action is needed for your payout account|Provider requirements due; hosted onboarding link created after login
connect.ready|PRACTITIONER|SELF|SERVICE|Your payout account is ready|Provider capabilities confirmed; professional verification remains separate
transfer.submitted|PRACTITIONER|SELF|SERVICE|Your practitioner payment is being released|Transfer accepted under approved release policy; not bank payout
transfer.failed|PRACTITIONER,ADMIN_FINANCE|SELF|URGENT|Your practitioner payment needs attention|Provider transfer failed or could not be created; no payout success claim
payout.pending|PRACTITIONER|SELF|SERVICE|Your bank payout is pending|Provider payout created/pending; display expected timing only if provided
payout.paid|PRACTITIONER|SELF|SERVICE|Your payout is marked paid|Provider reports paid; permit later failure/correction event
payout.failed|PRACTITIONER,ADMIN_FINANCE|SELF|URGENT|Your bank payout failed|Provider failure or correction received; reconcile and request next action
payout.reversed|PRACTITIONER,ADMIN_FINANCE|SELF|URGENT|Your payment release was reversed|Actual provider-supported reversal recorded; do not infer from refund alone
payout.details_changed|PRACTITIONER|SELF|SECURITY|Your payout details changed|Provider-confirmed account change; no full bank information in content
chargeback.opened|ADMIN_FINANCE|ADMIN|URGENT|A payment dispute needs evidence|Verified provider chargeback; deadline tracked; customer case notification separately scoped
chargeback.closed|ADMIN_FINANCE|ADMIN|SERVICE|A payment dispute has closed|Provider outcome reconciled to ledger; not a platform service-dispute decision
chargeback.funds_withdrawn|ADMIN_FINANCE|ADMIN|URGENT|A provider dispute withdrawal was recorded|Immutable signed provider balance entry; current administrator rechecked before fanout and email
chargeback.funds_reinstated|ADMIN_FINANCE|ADMIN|SERVICE|A provider dispute reinstatement was recorded|Immutable signed provider balance entry; no automatic refund or practitioner payout
chargeback.deadline_reminder|ADMIN_FINANCE|ADMIN|URGENT|A provider evidence deadline is approaching|Current response-required provider revision, exact deadline and active reminder window
chargeback.deadline_passed|ADMIN_FINANCE|ADMIN|URGENT|A recorded provider evidence deadline has passed|Current response-required provider revision and past deadline; verify current provider outcome without local loss or settlement decision
finance.recovery_retried|ADMIN_FINANCE|ADMIN|SERVICE|Provider event recovery retry queued|MFA administrator queues failed scan; current retry generation and pending/running status
finance.recovery_resumed|ADMIN_FINANCE|ADMIN|SERVICE|Provider event recovery scan resumed|An explicitly retried scan completed import; not proof of event processing or settlement
finance.reconciliation_mismatch|ADMIN_FINANCE|ADMIN|URGENT|Payment reconciliation needs review|Mismatch persisted after tolerance window; dedupe by reconciliation incident
''',
'Adverts and applications': '''
advert.payment_succeeded|ADVERT_OWNER,PAYER|ROLE|SERVICE|Your advert payment was received|Provider success for advert order only; distinct receipt from booking payment
advert.payment_failed|PAYER|SELF|SERVICE|Your advert payment was unsuccessful|Provider failure; advert not published
advert.published|ADVERT_OWNER|ROLE|SERVICE|Your role advert is published|Payment confirmed and moderation passed; listing dates committed
advert.match_found|MATCHED_PRACTITIONERS|ROLE|DISCOVERY|A matching ongoing role is available|Published advert and eligible opted-in practitioner at dispatch
advert.updated|ACTIVE_APPLICANTS|ROLE|SERVICE|A role you applied for changed|Material advert revision; private application data excluded
advert.expiry_reminder|ADVERT_OWNER|ROLE|REMINDER|Your role advert is nearing expiry|Provisional configured 7/1-day windows before effective application cutoff; live cycle, cutoff and management checked again at dispatch
advert.expired|ADVERT_OWNER,ACTIVE_APPLICANTS|ROLE|SERVICE|A role advertisement has expired|Listing deadline passed; application status preserved
advert.renewed|ADVERT_OWNER|ROLE|SERVICE|Your role advert was renewed|Renewal payment and new listing period confirmed; local simulator only until provider integration is approved
advert.closed|ADVERT_OWNER,ACTIVE_APPLICANTS|ROLE|SERVICE|A role advertisement has closed|Owner/admin closed listing; reasons scoped per recipient
advert.filled|ADVERT_OWNER,ACTIVE_APPLICANTS|ROLE|SERVICE|An ongoing role has been marked filled|Advertiser decision; no claim of platform employment contract or wage payout
application.submitted|ADVERT_OWNER,APPLICANT|ROLE|SERVICE|A role application was submitted|Named application consent snapshot committed; separate acknowledgement variants
application.updated|ADVERT_OWNER,APPLICANT|ROLE|SERVICE|A role application was updated|New application version; advertiser sees current authorised information
application.withdrawn|ADVERT_OWNER,APPLICANT|ROLE|SERVICE|A role application was withdrawn|Withdrawal saved; retention/access follows policy
application.shortlisted|APPLICANT|ROLE|SERVICE|Your role application was shortlisted|Advertiser publishes shortlist decision; internal notes not sent
application.unsuccessful|APPLICANT|ROLE|SERVICE|Your role application has an update|Explicit published rejection/closure outcome; no disclosure of chosen applicant
advert.refund_updated|PAYER,ADMIN_FINANCE|SELF|SERVICE|Your advert refund status changed|Confirmed advert refund lifecycle transition; state and amount scoped to payer
''',
'Reviews and support': '''
review.requested|BOOKING_MANAGERS|BOOKING|OPTIONAL|You can review your completed booking|Completed platform booking; one authorised review per booking; optional email preference
review.published|REVIEW_SUBJECT|SELF|SERVICE|A review of your cover was published|Moderated eligible review committed; no raw review text in notification
review.moderation_update|REVIEW_AUTHOR|SELF|SERVICE|Your review has a moderation update|Recorded decision; never include private reported content
support.enquiry_received|ENQUIRER,ADMIN_SUPPORT|SELF|SERVICE|Your enquiry was received|Anti-spam checks pass; one receipt plus staff ticket; no echo of untrusted input
support.case_assigned|ASSIGNED_ADMIN|ADMIN|SERVICE|A support case was assigned to you|Committed assignment; authorised staff only
support.case_status_changed|CASE_PARTIES|CASE|SERVICE|Your support case status changed|Published status transition; internal notes excluded
support.response_overdue|ADMIN_SUPPORT|ADMIN|URGENT|A support response is overdue|Agreed SLA exceeded; incident deduplication, no repeated mail storm
''',
'Operations': '''
ops.worker_unhealthy|ADMIN_OPS|ADMIN|URGENT|A background worker needs attention|Repeated failed cycles or a missed successful-cycle deadline; one incident per task, verified successful-cycle recovery
ops.email_blocked|ADMIN_OPS|ADMIN|URGENT|An important email could not be delivered|Permanent bounce/complaint for critical notice; incident per destination/window; never email bad destination
ops.delivery_dead_letter|ADMIN_OPS|ADMIN|URGENT|Notification delivery needs intervention|Retry policy exhausted or permanent template error; do not recursively alert on alert failure
ops.provider_outage|ADMIN_OPS|ADMIN|URGENT|A notification provider is unavailable|Circuit breaker opened; independent monitor and admin inbox remain available
ops.queue_lag|ADMIN_OPS|ADMIN|URGENT|Notification processing is delayed|Queue/outbox lag crosses sustained threshold; one incident plus recovery
ops.incident_recovered|ADMIN_OPS|ADMIN|SERVICE|A notification incident has recovered|Health restored; replay reviewed; old urgent notices not blindly resent
ops.urgent_notice_unacknowledged|ADMIN_SUPPORT|ADMIN|URGENT|An urgent operational incident needs follow-up|Approved acknowledgement deadline exceeded; human contact procedure required
ops.backup_restore_failed|ADMIN_OPS|ADMIN|URGENT|A recovery check needs attention|Backup or restore test failed; no customer record content in alert
ops.security_incident|ADMIN_OPS|ADMIN|URGENT|A security incident needs review|Confirmed incident created; security audience only
'''
}

ROLE_DESCRIPTIONS = {
'AUTH_TARGET':'Exact destination from verified Auth challenge; no marketing or booking data.',
'SELF':'Subject user; verified current destination except documented security/deletion exceptions.',
'SECURITY_TARGETS':'Verified old and new account addresses, security-only variants.',
'INVITEE':'Exact invitation address; no account/organisation enumeration.',
'ORG_OWNERS':'Active organisation owners authorised for membership administration.',
'MEMBER':'Affected membership subject; self-only notice even after access removal.',
'PAYER':'Recorded responsible payer or finance delegate for this order; not every org member.',
'PRACTITIONER':'Practitioner subject of the evidence/payment/profile event.',
'DOCUMENT_OWNER':'Uploader who owns the private evidence submission.',
'BOOKING_MANAGERS':'Current authorised managers for this booking/represented organisation.',
'SELECTED_PRACTITIONER':'Practitioner selected in this confirmed booking only.',
'JOB_OWNER':'Authorised requester responsible for this job.',
'MATCHED_PRACTITIONERS':'Eligible, opted-in practitioners selected in cursor batches and revalidated.',
'ACTIVE_QUOTERS':'Authors of active quotes on this job; each receives a private variant.',
'QUOTE_AUTHOR':'Author of the affected quote.',
'OTHER_QUOTERS':'Other active quote authors after payment-confirmed booking; exclude winner.',
'REPLACEMENT_REQUESTER':'Authorised initiator of replacement cover.',
'ORIGINAL_BOOKING_MANAGERS':'Authorised managers of the linked original booking.',
'THREAD_OTHER_MEMBERS':'Current authorised members for this conversation excluding message author.',
'THREAD_MEMBERS':'Current authorised members of this conversation.',
'MESSAGE_AUTHOR':'Author of the affected message; self-only moderation notice.',
'REPORTER':'User who submitted the moderation report.',
'AFFECTED_MEMBER':'Affected conversation member; notice reveals no revoked content.',
'BOOKING_COMPLETER':'Named job poster/authorised delegate allowed to confirm completion.',
'CASE_PARTIES':'Booking requester, selected practitioner, current managers and assigned payer for a minimal status update; not all evidence shared.',
'SUPPORT_CASE_PARTIES':'Authenticated support requester with current conversation access and current active administrators in the original audience; guest submitted addresses are not recipients.',
'EVIDENCE_RESPONDENT':'Specific party asked for evidence.',
'EVIDENCE_SUBMITTER':'Specific party submitting evidence.',
'ADVERT_OWNER':'Authorised advert managers of the advertising organisation.',
'ACTIVE_APPLICANTS':'Applicants to this advert, individually; never a shared recipient list.',
'APPLICANT':'Subject applicant only.',
'REVIEW_SUBJECT':'Practitioner reviewed on a completed booking.',
'REVIEW_AUTHOR':'Author of the affected review.',
'ENQUIRER':'Enquiry sender subject to anti-abuse checks; external receipt is email only.',
'ASSIGNED_ADMIN':'Staff member assigned to case with current case permission.',
'ADMIN_VERIFY':'Staff holding verification-review permission.',
'ADMIN_SUPPORT':'Assigned support queue/staff, scoped by booking/case.',
'ADMIN_MODERATION':'Assigned moderation staff; private evidence access logged.',
'ADMIN_FINANCE':'Staff holding finance permission.',
'ADMIN_OPS':'On-call operations/security staff; minimal incident metadata only.'
}

catalog=[]
for group, raw in GROUPS.items():
    for line in raw.strip().splitlines():
        event, recipients, privacy, category, subject, trigger = line.split('|')
        channels=['email'] if category=='AUTH' or event=='organisation.invited' else ['in_app','email','push']
        catalog.append({
            'event_type':event,'schema_version':1,'group':group,'status':'specified_not_implemented',
            'recipient_selectors':recipients.split(','),'privacy':privacy,'category':category,
            'trigger_and_guard':trigger,'channels':channels,'email_required_by_default':True,
            'email_template_id':event+'.email.v1','email_subject':subject,
            'email_content_contract':'Safe contextual summary and authenticated action link; recipient-specific projection. No raw message/evidence, secrets, personal identifiers of other users or private payout details.',
            'notification_route': '/account' if category=='AUTH' else '/notifications/{notification_id}',
            'timing':'on_committed_event' if category not in ['REMINDER'] else 'on_versioned_due_schedule',
            'preference_rule':'optional_opt_out' if category in ['DISCOVERY','OPTIONAL'] else ('message_email_default_on_user_can_mute_thread' if category=='MESSAGE' else 'essential_service_or_security'),
            'push_rule':'requires_authorised_device_and_OS_permission; generic_payload_only; current_preferences; no_delivery_guarantee',
            'idempotency_key':'event_id + recipient_id + purpose; channel delivery adds channel + endpoint_id',
            'retry_policy':'auth_provider_owned' if category=='AUTH' else 'bounded_transient_backoff_v1',
            'dispatch_guard':'Revalidate current audience, access, destination, suppression, consent/preferences, state/version and expiry; record skip reason.',
            'required_test_ids':['N01','N02','N03','N04','N05'],
            'source':'User 2026-12-02 expansion + brief + proposed implementation details'
        })

# Keep post-audit additions and verified local annotations reproducible. Never
# silently replace the richer runtime catalog with the original PDF's snapshot.
additions=json.loads((ROOT/'planning/notification-catalog-additions.json').read_text())
by_type={e['event_type']:e for e in catalog}
for event_type,patch in additions['patches'].items():
    if event_type not in by_type:raise ValueError(f'Unknown patched event: {event_type}')
    by_type[event_type].update(patch)
for event in additions['additional_events']:
    if event['event_type'] in by_type:raise ValueError(f'Duplicate event: {event["event_type"]}')
    catalog.append(event)
    by_type[event['event_type']]=event

contract={
    'version':'2.0.0','date':'2026-12-02','status':'planning_contract_not_runtime',
    'scope':'Every listed business notification has email coverage by default. User preferences, authorisation, blocked destinations, expiry and provider limitations apply. Delivery telemetry/read/typing never recursively generate customer email.',
    'recipient_selectors':ROLE_DESCRIPTIONS,
    'event_envelope_required':['event_id','event_type','schema_version','occurred_at_utc','aggregate_type','aggregate_id','aggregate_version','actor_id_nullable','organisation_id_nullable','correlation_id','causation_id_nullable','privacy_class','resource_references','policy_version'],
    'forbidden_event_fields':['password','auth_token','bank_account_number','document_bytes','raw_message_body','raw_email_addresses','clinical_notes'],
    'internal_events_without_customer_email':['message.draft_saved','message.typing','message.read','notification.read','delivery.accepted','delivery.delivered','delivery.bounced','delivery.complained','delivery.opened','delivery.clicked','worker.heartbeat','outbox.published'],
    'delivery_states':['planned','queued','leased','provider_accepted','delivery_confirmed','retry_scheduled','ambiguous','permanent_failure','suppressed','expired','dead_letter'],
    'retry_policy':{'name':'bounded_transient_backoff_v1','proposed_delays_seconds':[30,120,600,1800,7200],'jitter':True,'max_attempts_including_initial':6,'honour_retry_after':True,'cutoff':'event-specific expires_at; do not resend if superseded','ambiguous_provider_result':'reconcile before retry; external exactly-once email is not guaranteed'},
    'events':catalog
}
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--check',action='store_true',help='Verify the checked-in catalog without overwriting it')
args=parser.parse_args()
target=OUT/'notification-event-catalog.v2.json'
if args.check:
    if not target.exists() or json.loads(target.read_text())!=contract:
        raise SystemExit('Notification catalog differs from its maintained generator inputs')
    print(f'Verified {len(catalog)} reproducible notification events')
else:
    target.write_text(json.dumps(contract,indent=2)+'\n')
    print(f'Wrote {len(catalog)} notification events across {len(GROUPS)} groups')
