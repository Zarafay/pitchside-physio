# Pitchside Physio — local development

A local implementation of the Pitchside Physio cover marketplace. The web application and Expo Android/iOS codebase use one versioned API and one local Supabase database. This is not approved for public production release.

See [Hosting and email](docs/hosting-and-email.md) for the build configuration, runtime dependencies and email options. Never copy a developer environment file into a hosted build.

For the isolated serverless deployment, see [Vercel staging](docs/vercel-staging.md).

## Open locally

- Web: http://localhost:3008
- Mobile codebase, web renderer for QA: http://localhost:8088
- API health: http://127.0.0.1:4100/api/health
- Local Supabase Studio: http://127.0.0.1:55423
- Local captured email: http://127.0.0.1:55424

The mobile web renderer verifies shared UI/API behavior. Separately, a local Android debug APK has been installed and tested on an API 36 emulator for role access, MFA, session restoration and private photo/notification flows. iOS native compilation and signed release testing remain open. See [local native build instructions](docs/native-local-build.md) for the reproducible Android build and exact verification boundary.

Native requests now share session refresh and reject late responses from a previous account. Secure-storage failures have a recovery screen, and an Android outage test verified immediate private-screen clearing on sign-out and a bounded timeout. See [native session recovery](docs/native-session-recovery.md) for failure handling and remaining device limits.

**Profile → Account & notification settings** in the app now manages native notification permission and registered devices. Registrations are bound to the installation and sign-in; remote disable and sign-out prevent background refresh from enabling them again. Android permission and revocation controls have been checked on the local emulator. APNs/FCM delivery remains disabled; see [native push lifecycle](docs/native-push-lifecycle.md) for the evidence and remaining provider/device work.

The internal [SNS push dispatcher](docs/sns-push-delivery.md) now tracks each device separately, checks current access before sending, holds uncertain acceptance and protects rotated tokens from stale failures. **Admin console → Deliveries** shows per-device outcome counts. These are offline provider contracts; the local worker does not activate SNS or send real push notifications.

Push intents now have an [immutable original-event expiry](docs/push-freshness.md). Delayed work cannot reset the age of a notification, expired push is suppressed independently of inbox/email, and Android/Apple payloads use only the remaining TTL. The default five-minute age policy is provisional and does not activate live delivery.

A separate [supervised push runtime](docs/push-worker-runtime.md) now composes planning, per-device dispatch, expiry and lease recovery. Failed planning has durable backoff and an admin attention state, and shutdown drains active publishes before closing provider clients. It is verified with intercepted SDK traffic and is not activated by the local daemon.

The [supervised email pipeline](docs/notification-worker-runtime.md) now composes separate outbox, email and feedback runtime stages. Email queue identity is committed atomically with fanout, and delivery recovery is scoped to the selected queue. End-to-end provider traffic remains intercepted locally.

The internal [push feedback pipeline](docs/push-feedback.md) separately records FCM/APNs service handoff, delivery failures and contradictory evidence. It authenticates the queue source, preserves newer device registrations and acknowledges messages only after a database commit. Its AWS template and isolated Lambda package are prepared locally; they have not been deployed.

The mobile app now [refreshes foreground data on notification receipt and app resume](docs/mobile-live-refresh.md). Updates stay bound to the signed-in account, bursts are batched, and screen input is preserved. Android was checked using locally scheduled notifications; this does not activate real push delivery.

Android account exports now save directly into a device folder selected through the system picker. Native QA verified password rejection, cancellation, saved JSON matching the server archive, private cache cleanup and the paired inbox/local email notification. See export verification (local artifact) for device and automated evidence; iOS native sharing remains unverified.


The [notification coverage audit](docs/notification-coverage-audit.md) currently locates producer paths for 223 of 227 definitions, with three Auth-provider flows and one remaining full-erasure completion gap. Source coverage does not prove complete inbox/email/push delivery, native acceptance or production readiness; the full goal remains active.

[Profile editing and work preferences](docs/profile-preferences.md) now share web/app controls, stale-save protection and private owner notifications. Travel-radius matching and native-device acceptance remain separate work.

## Start and stop

Node 24 and npm are used. Install with `npm ci` from this directory. Start the project with `./scripts/start-local.sh`; this uses the isolated `pitchside-local` Colima profile, captures Supabase output into ignored `.local/`, writes private `.env.local`, applies migrations and idempotently seeds synthetic records. The script requires Colima and Docker installed on the Mac.

`npm run dev` starts the API and web after the database is ready. From `apps/mobile`, run `npx expo start --web --localhost --port 8088` for the local mobile renderer. iOS Simulator uses the host loopback URL. Android Emulator uses `10.0.2.2:4100`; physical-device networking and signing are separate release work.

Local background work now uses [independent supervised loops and graceful shutdown](docs/local-worker-runtime.md). `npm run worker` runs one maintenance pass; `npm run worker:watch` runs continuously. The API embeds those loops by default. Worker failures and cycle timestamps are visible in local API health, and shutdown drains active work before closing the database.

Migration 83 adds persistent progress tracking for fourteen local tasks. Repeated failures or missed successful-cycle deadlines generate administrator incidents with email/inbox notices; a newer successful cycle confirms recovery. Run `npm run worker:monitor:watch` separately for local stopped-worker detection and notification fallback. It still depends on the same host and PostgreSQL; external monitoring and launch-approved timings remain release requirements.

Stop development processes with Ctrl-C in their owning terminals. To stop only this database stack: `DOCKER_HOST="unix://${HOME}/.colima/pitchside-local/docker.sock" npx supabase stop`. Do not stop unrelated Colima profiles or Docker contexts. No public deployment commands are included in the startup script.

The startup script also starts a dedicated local ClamAV container (3 GiB memory limit, loopback port 55426). `npm run scanner:start` starts or checks it independently. Initial setup downloads the official Debian packages and public antivirus signatures; uploaded documents stay local. Signatures refresh every two hours, and scans fail closed if they are over 72 hours old. Stop only this scanner with `DOCKER_HOST="unix://${HOME}/.colima/pitchside-local/docker.sock" docker stop pitchside-document-scanner`.

Qualification and insurance uploads enter a private quarantine queue. Download and administrator approval require a clean scan of the same SHA-256 bytes. Failed scans have bounded retries and an access-controlled, audited retry action; scanner-positive files require replacement. The scanner does not certify document authenticity or replace sanitised previews and production isolation review.

## Synthetic accounts

Before running the startup script, seeding, or using integration tests, provide a unique local-only `LOCAL_DEMO_PASSWORD` of at least 16 characters through the process environment or an ignored, owner-readable `.env.demo.local` file in the repository root. Keep this file separate from `.env.local`, which setup regenerates. Use the normal login form. No password is embedded in either client.

New local databases use `admin@example.test`, `club@example.test`, `physio@example.test`, `therapist@example.test` and `new@example.test`. Full administrators sign in with email and password. Delegated staff must enroll in MFA. For an existing database, use the existing local password and set `LOCAL_DEMO_ADMIN_EMAIL` to the original administrator address if it differs. Reseeding does not change existing passwords. Never reuse a demo password for a real account.

## Implemented flows

Public opportunities and filters; six-step fixture/seasonal/yearly request forms; quotes and reconfirmation after edits; credential eligibility and private document upload/review; staged renewal reminders, administrator expiry/rejection alerts and searchable paginated review queues; availability blocks; transactional booking reservations and provider overlap exclusion; local payment confirmation and selected identity reveal; named seasonal applications, shortlist, filled-role decisions, deadline enforcement and private paginated application history/withdrawal; separate requested cutoff and paid advert period, 7/1-day reminders and idempotent local advert renewal; anonymous moderated/preapproved fixture messages and named paid-booking messages; poster-authorised completion with membership/payment/case guards, independent historical-review access, review moderation, cancellation/dispute cases, deadline-bound mutual reschedule proposals with unchanged-booking expiry and guarded notifications; local refund/payout ledger actions; explicit personal/team posting and multi-organisation workspaces with independent owner/manager/finance roles; organiser teams and email-bound invitations for existing or new accounts with expiry/resend/revoke; versioned payer proposal/acceptance before quote selection; first-verified practitioner registration alerts with direct admin account review; inbox and local email; preferences including thread email mute; admin audit and delivery queues.

Mobile supports discovery, quoting/applying, six-step posting, requester comparison/shortlisting, payer proposal and payment-responsibility acceptance/decline, team creation/invitations/acceptance/removal, ongoing-role filled/close decisions, advert renewal, private requester listings including unpaid/expired requests, and application tracking/withdrawal, booking details/payment simulation/completion, cancellation/dispute/no-show cases, reschedule proposal/response/deadline/history, reviews, messages, exact booking/conversation notification navigation, profile editing, credential upload, availability blocks and account-wide email preferences. Some operations are currently web-admin-only; see the implementation status rather than assuming full native parity.

## Architecture

- `apps/web`: Next.js App Router, React and responsive custom CSS, local font files and licensed pitch photo.
- `apps/api`: Nest-hosted Express API, schema validation, Supabase authentication, authorisation for each domain action, PostgreSQL transactions.
- `apps/mobile`: Expo SDK 58 / React Native / Expo Router; SecureStore for native refresh/access tokens; the same `/api/v1` API.
- `supabase/migrations`: schema, row-level security, booking/time constraints, private event outbox and delivery records.
- `packages/contracts/src`: shared Ireland-time validation and provisional commercial policy values.
- `tests`: executable API/database/security/notification tests. Earlier planning acceptance specifications are not counted as executed tests.
- `infra/aws`: review-only cloud infrastructure artifacts. No AWS stack has been created.

Domain tables are not directly exposed through Supabase's public Data API. Authenticated users can directly read only their own profile and notifications through RLS, with an active-session and non-suspended-account check. Logout revokes API and Data API read access even before the old JWT expires. Privileged domain operations go through the API. The API and worker use `pitchside_api`, a restricted non-owner role without superuser, role-management or RLS-bypass privileges. Its explicit service policies allow authorised backend work across domain rows; client `authenticated` policies remain separate. Hosted grant review, managed secrets and service separation are still required.

## Runtime database privileges

`npm run db:setup` writes the restricted connection to private `.env.local` and the migration/test connection to separate private `.env.admin.local`. Both are ignored by Git. Run `npm run db:migrate`, then `npm run db:runtime` to configure the runtime login, and `npm run db:seed` for synthetic accounts. The startup script performs this order. Setup preserves the runtime password and rate-limit key. Never put owner credentials back in `.env.local`.

The API/worker reject the administrative context, including when imported by another script. Every new runtime connection verifies the project marker and restricted role attributes. Auth status is available through two explicit minimal functions; runtime SQL cannot read password hashes, refresh tokens or MFA secrets. Runtime also cannot change schema, migration history, admin/role/email profile fields or existing payment/audit records. Normal profile editing and verification use column-specific grants. New tables receive no automatic runtime access.

`npm test` explicitly selects the administrative context for synthetic fixture setup/cleanup; requests still exercise the separately running restricted API. For targeted tests use `npm test -- tests/runtime-role.test.ts`. The service role key used by Supabase Auth/Storage remains a privileged server credential, so this database boundary does not replace a hosted secrets and process-isolation review.

The test launcher runs files sequentially against the shared local services and waits for any retained local IP budget to expire before starting. Each focused functional file checks available API/auth/MFA headroom before setup; large integration groups also respect the real cooldowns. Expect a full run to take several minutes. Rate-limit tests use isolated budgets and still assert denials. Avoid driving the application manually during a full suite, because browser requests share the same local API limits.

## Request limits

API request budgets live in a private PostgreSQL table and survive API restarts. Shared atomic counters enforce 30 authentication requests/minute, 30 MFA requests/minute and 300 general API requests/minute per direct client IP. Message writes and new support enquiries additionally share a 30/minute budget per authenticated account. Invitation creation and resends share a separate 20/minute account budget; resending the same invitation has a 60-second cooldown. These provisional fixed-window values can allow bursts across a window boundary and need production load/abuse review.

Only keyed hashes of subjects are stored. `db:setup` creates and preserves `RATE_LIMIT_SECRET`; every API instance must use the same key. Rotating the key changes bucket identities, so do not rotate it casually. The local listener does not trust forwarded IP headers. Hosted reverse-proxy trust, edge/WAF controls and load validation remain release work. A failed budget-store check returns 503 before route work; exhausted budgets return 429 with `Retry-After` and a visible retry interval. Expired counters are pruned in bounded batches after 24 hours. Provider webhooks use their own signature/inbox boundary and still need hosted edge rate protection.

## Notification guarantees and limits

Business transactions write their event to a private outbox atomically. The local worker fans out unique `(event, recipient)` inbox records and unique `(notification, channel)` delivery intents. It claims work using PostgreSQL locks. Email delivery claims one item at a time; each preflight runs inside its failure boundary and rereads current destination/preferences, so one failed check cannot strand a claimed batch. Fanout uses per-event savepoints, bounded backoff and a held-event admin queue, so a malformed event does not stop the rest of the batch. Audited replay preserves the inbox/delivery uniqueness constraints. It rechecks recipient access, discovery eligibility, message preference, thread mute, email suppression and reminder schedule version before email delivery.

Mail goes only to the local Mailpit SMTP sink. Retryable failures use bounded exponential delays. Unknown/ambiguous external acceptance is held for reconciliation, not blindly replayed. Every email claim has a fresh token and a 60-second lease. Before SMTP begins, the worker atomically marks that boundary and renews its lease. All result writes require the same still-valid ownership token. Expired preflight work retries with bounded backoff; expired work that reached the SMTP boundary is held as ambiguous. API startup no longer changes another active worker’s claims. Six exhausted attempts or an ambiguous send create one operator incident; incident-email failures cannot create an endless alert loop. A 30-second SMTP wait deadline bounds local worker waiting without pretending to cancel external acceptance. In-app read receipts do not cancel message email. Essential categories remain enabled. Push intents are recorded as `unsupported` until provider/device configuration exists.

An administrator can use **Admin console → Deliveries → Check local capture** for held email with an attempt snapshot. Each SMTP attempt records a unique Message-ID, recipient and subject/plaintext hash before sending. Only one matching Mailpit capture can resolve the hold, atomically with its audit record. Missing, conflicting, duplicate or unavailable evidence stays held; older attempts without snapshots also stay held. This action never sends an email or changes the application's inbox read state. Its evidence confirms local capture only, not recipient delivery or reading. The lookup uses the configured loopback Mailpit port with a five-second total deadline and bounded response sizes.

Open, unfilled single fixtures now notify the responsible requester at provisional 24-hour and 2-hour windows before arrival. Only the current window is sent after downtime. A live booking, removal, closed state, old job version/arrival or lost requester authority suppresses the reminder; the same guards run before inbox fanout and before SMTP. Quotes alone do not count as confirmed cover. These timings are configurable in `packages/contracts/src/policies.ts` and still need launch approval.

Paid fixture reminders use the shared provisional policy: 24 hours and 2 hours before arrival, a requester completion prompt after the fixture, a follow-up after 24 hours and administrator review after 72 hours without confirmation. These timings need launch approval. The scheduler selects the current useful window, records each once per schedule version, and never releases money on timeout. The admin **Completion reviews** queue stays visible until completion, a superseding schedule/state or an open review case; administrators can inspect the booking and open an audited case that pauses payout eligibility. Reminder inbox/email content includes the venue, arrival, fixture times in Europe/Dublin, duties and equipment. Fanout and email dispatch recheck payment, state, current window, schedule version and recipient authority. Previously delivered inbox records remain historical.

The 157-event catalog is a design contract. It does not mean 157 business event producers or all provider webhooks are implemented. `output/implementation/status.json` explicitly records release gaps. No exactly-once external email or device-delivery guarantee is made.

## Email verification

Website and mobile signup use the same Supabase Auth signup and verification endpoints. Email confirmation is enabled in `supabase/config.jsonc`; the local Auth hook and encrypted email queue supply a six-digit code with a 30-minute expiry. A separately monitored worker captures delivery in Mailpit; see [Auth email gateway](docs/auth-email-gateway.md). New profiles are created atomically with Auth users from a small allowlist of non-privileged metadata. Verification emits its welcome event only after Auth confirms the address. API and direct Data API reads both require verified email and an active session.

Use `/verify-email` on the website or “Enter verification code” on the app to resume signup. Resend responses do not reveal whether an account exists. Signup and recovery emails are Auth-owned; their codes/tokens never enter the business outbox. Local Supabase must be restarted after changing Auth/template configuration; `supabase stop` preserves its database backup.

## Password recovery

“Forgot password?” in the app opens an in-app reset flow: request a six-digit recovery code, then enter the code and a confirmed new password. The local recovery email also retains the website reset link. Both paths share recent-email-proof checks and session revocation. A completed reset returns to sign-in; recovery tokens are not saved in the app. The code is single-use and expires after 30 minutes. Password-change security notifications contain no password or code. For existing Pitchside profiles, the Auth password-storage change, old-session revocation, audit and outbox event now commit in one database transaction. Direct Auth/admin password updates follow the same rule; no API callback is needed. Verified authenticator factors are retained. Real-device autofill, admin recovery policy and ambiguous-response handling remain release work.

## Administrator and staff sign-in

After migration 205, a full administrator can use all Pitchside admin sections with a current email and password login, including finance, private records and staff permissions. Anyone who obtains that password can access those sections. Existing authenticator factors stay enrolled. The API checks the signed login method, the active Auth session and the current administrator role. A recovery link or a stale token from before an MFA upgrade does not qualify.

Delegated finance, support and verification staff still need a verified authenticator and their assigned department permission. The API reports actual MFA status separately from password access. Direct database access policies remain unchanged. Apply migration 205 before starting the updated API. The shared API controls both web and mobile sign-in.

Supabase uses dedicated ports 55420–55425. Startup checks for conflicts, and the API validates configured loopback endpoints plus a private project marker on every new database connection. A mismatch fails before business queries. Keep other local projects and their listeners untouched.

## Payment backend

`PAYMENT_PROVIDER=local_simulator` is the default. The optional `stripe_test` adapter creates server-priced, idempotent PaymentIntents and accepts signed platform test callbacks at `/api/webhooks/stripe`. A durable minimal webhook inbox feeds ledger reconciliation, late-payment review and bounded refund handling. Web Payment Element and Android/iOS PaymentSheet code use this same attempt; account-backed card/3DS and refund validation, plus Connect transfers/payouts remain release work. Provider-funded bookings are excluded from simulator money actions.

Local setup preserves optional Stripe configuration and generates a private synthetic webhook secret for offline fixtures. Account-backed testing later requires matching `STRIPE_PUBLISHABLE_KEY=pk_test_…`, `STRIPE_SECRET_KEY=sk_test_…`, the pinned `STRIPE_ACCOUNT_ID=acct_…` and the signing secret for that specific listener; do not reuse the generated fixture secret as evidence of a configured Stripe endpoint. Tests intercept SDK transport or post signed callbacks to localhost and never contact Stripe. New reservations use the configured provider; existing provider bookings cannot fall back to simulation. Card checkout is unavailable without test configuration. A browser/native success callback only starts a bounded booking-status refresh; verified backend processing controls booking confirmation and identity disclosure. The web SDK loads only after the payer opens checkout. Client secrets remain in memory and are removed from browser return URLs; hosted ingress/APM query redaction remains a release requirement.

## Validate

```sh
npm run typecheck
npm test
npm run build
npm run export:local --workspace mobile
cd apps/mobile
CI=1 npx expo lint App.tsx src --no-cache
```

The integration test runner requires the local API/database and synthetic seed. It creates and cleans up its own test opportunities. It never calls a payment provider or sends internet email. Auth-heavy groups wait for the local rate-limit window, so the current full suite takes about 10–12 minutes.

## Production boundary

`APP_ENV` must be `local`; the API refuses other environments. The default payment flow, refunds and payouts are simulations. A test-only Stripe backend adapter is implemented and exercised with offline fixtures; account-backed checkout and settlement are not connected. New registrations require a six-digit email code captured in Mailpit. Only the five seeded demo accounts are pre-confirmed. Native push is not connected. No real funds, live worker services, SES domain, release binaries or store submissions have been created.

The API, database, authentication, storage, scanner, WebSocket endpoint and worker configuration assume a local environment. Public hosting requires production service configuration, tested backups, access controls and provider verification. The web build alone does not provide these services.

## Admin management and team access

The local admin console includes overview totals, searchable jobs/bookings, account and club search with paginated account records, advertisement moderation, verification/moderation/case queues, simulated payouts, notification recovery and a financial CSV export. Financial totals explicitly separate local simulation from Stripe test entries; processing fees and net revenue remain unavailable until provider reconciliation. The export is access-controlled, audited, formula-safe and limited to 10,000 ledger rows per date range.

Organisation owners and managers can find shared jobs and conversations. Removing or demoting a manager revokes management/chat access, including queued message emails. Historical read/mute state is not an access grant. Finance can pay only bookings assigned to them. Pre-booking payer changes require a current manager's proposal and the selected recipient's explicit acceptance of the fixture version; finance membership alone does not transfer responsibility.

Ten operational admin queues now use searchable 25-record cursor pages with current totals, status filters and automatic recovery when a reviewed page becomes empty. See [docs/admin-queues.md](docs/admin-queues.md) for access checks, the local API response change and scope and load-test limits.

Account history also has complete navigation for its requests, bookings and verification evidence, including booking participation filters and current club memberships. See [docs/admin-account-history.md](docs/admin-account-history.md) for the exact scope and local API change.

Private profile photos now work across web/mobile with scanned, metadata-stripped local previews and booking/application access checks. Cloudinary signed authenticated upload/read/delete contracts are tested offline; the local runtime does not upload or return public provider URLs.


## Club ownership handover

In **Club & team**, the current owner can propose an existing manager or finance member as the new owner. Both parties confirm their password, and the recipient must accept within the provisional 24-hour window. The old owner remains a manager; existing payment and poster-completion obligations do not move. Role changes or leaving/rejoining invalidate pending consent. Local inbox/email records cover request, acceptance, decline, cancellation and expiry. Exceptional owner recovery requires a separate policy.

Shared time, policy and notification-route modules are exported by the `@pitchside/contracts` npm workspace used by API, website and mobile. Run `npm install` at the repository root after checkout. The mobile workspace regression test checks actual Expo watch roots so shared source changes cannot silently fall outside Metro’s workspace graph.


## Download your account data

Open **Preferences → Your account data** on the website, or **Profile → Notification settings** in the app. Confirm your password to prepare a private JSON archive, then confirm again to download it. A fresh archive replaces the previous one; each expires after 30 minutes. Read the included scope/exclusions before using it. Clean credential files are downloaded separately from your profile. Larger archives and broader privacy requests currently require assisted handling; full erasure and approved retention remain release work. Native saving uses the device’s share sheet and needs real-device validation.


## Account closure and retained records (local preview)

**Preferences → Account deletion** on web and **Profile → Notification settings → Account deletion** in the Expo app let the holder request or cancel a review after password confirmation. The account stays open during review. Administrators use **Admin console → Privacy** to record public/internal notes, review current obligations and mark a request ready for the holder's confirmation. Administrators cannot approve their own review.

After a ready review, the holder must read the retention notice, acknowledge permanent access removal, type `CLOSE` and confirm their password. Readiness expires; outstanding responsibilities are checked again. Confirmation immediately disables sign-in and existing sessions. A leased worker removes local credential objects, clears personal profile/photo/message contributions and irreversibly soft-deletes the Auth identity. Failures remain visible and retryable by an administrator, with an audit reason. The final local email links to support rather than a signed-in workspace.

**Closure is not complete erasure.** Structured booking/payment records, historical job/case text, provider/security audit and backups are retained under a provisional policy. The administrator's closed queue reports that boundary. Broader erasure, approved retention durations, external-provider cleanup and restored-deletion suppression remain release work. The temporary receipt address expires after seven days; that does not erase provider captures or backups.

The current closure evidence is recorded in `output/implementation/account-closure-verification.json`. Earlier review-only evidence remains in `deletion-review-verification.json` as a historical checkpoint. All mail stays in local Mailpit and the site remains local-only.

The closure concurrency audit is in [docs/account-closure-write-audit.md](docs/account-closure-write-audit.md). Open requests assigned to a finance payer hold closure until responsibility is explicitly reassigned. Historical case settlement remains available without restoring a closed participant.

Linked replacement cover is available locally in both six-step forms. Authority, separate payer responsibility, original cancellation review and notification/privacy boundaries are described in [docs/replacement-cover.md](docs/replacement-cover.md). Production payment/push delivery and commercial policy approval remain open.

Notification source coverage can be inventoried with `python3 planning/audit_notification_sources.py`. Its output (local artifact) lists literal references and explicitly does not certify producers or provider delivery. Focused gaps (local artifact) distinguish verified local information-request and proposal-expiry lifecycles from remaining provider settlement and delivery work. Catalog definitions are not completion evidence.

Credential reviews now distinguish additional-information requests from rejection. Practitioners can respond on web or mobile and optionally link replacement evidence; administrators retain the full exchange and final decision explanation. Replies remain pending until reviewed, and scan/expiry gates still apply. See [review lifecycle](docs/credential-information-review.md) and local verification (local artifact).

Reschedule timing, role boundaries and verification: [reschedule lifecycle](docs/reschedule-lifecycle.md).

Administrators can inspect signed dispute withdrawals and reinstatements in **Admin console → Cases → Review provider balance journal**. Gross, fees and net remain separate, currencies are not mixed, and a provider win does not release a payout. See [provider balance journal](docs/provider-balances.md) for local evidence and remaining reconciliation work.

Provider evidence deadlines now have provisional 72-hour/24-hour reminders, overdue alerts and current-state filters in **Admin console → Cases**. Under-review or terminal provider updates suppress action reminders; missing deadlines are explicitly visible. See [deadline lifecycle](docs/provider-dispute-deadlines.md).

Provider event recovery: [durable scans and admin retry](docs/provider-event-recovery.md). Disabled by default; offline provider evidence only.


## Administrator refund requests

**Admin console → Payments → All attempts → Manage refund requests** now queues full or partial refunds for verified Stripe test captures. The same controls appear on provider-backed cases. An administrator supplies the amount and internal reason; one unresolved instruction per booking prevents competing refunds. The saved request holds practitioner settlement and opens or retains a review case. It does not cancel cover or resolve that case.

External dispatch remains off: `STRIPE_REFUNDS_ENABLED=false`. Explicit test dispatch additionally requires `PAYMENT_PROVIDER=stripe_test`, a test secret and the pinned `STRIPE_ACCOUNT_ID`. The worker verifies the account, uses a durable request UUID as its provider idempotency key, and holds ambiguous create retries after 20 hours. The retry window is a conservative local policy, not a launch-approved operational policy. A provider response alone never creates a refund ledger entry; the signed/recovered event path does that.

For held requests whose original provider ID is known, enter **Existing Stripe refund ID** and a review reason. That ID is an unverified candidate until a read-only provider lookup matches the original request metadata, account, payment, amount and currency. This path does not create another refund. Requests associated with chargebacks or released practitioner settlements remain held for separate reconciliation. Externally created refunds without matching request metadata cannot be attached through this control.

Request, held and retry phases have inbox/email intents with current-recipient and revision checks. Provider processing/success/failure phases retain their own notifications. Local evidence is recorded in `output/implementation/refund-requests-verification.json`; no actual Stripe refund, remote email or deployment is implied.


## Expired checkout cancellation

When a reserved Stripe-test booking expires, the scheduler records a durable cancellation instruction with the expiry transaction. **Admin console → Payments** includes queued/held cancellations in its default attention filter; **Expired checkout cancellations** filters them directly. **Review expired checkout** shows the instruction and retry controls. Payer notifications keep the booking expired and never imply that cancellation returned captured funds.

`STRIPE_CANCELLATIONS_ENABLED=false` keeps external dispatch off. The optional sandbox worker verifies the pinned account, retrieves the original intent, validates its amount/currency and attempt/booking metadata, then cancels only that object with a stable command key. Unknown or mismatched IDs are held. An administrator may supply the original intent ID and review reason; the candidate remains untrusted until the GET response matches. The worker never creates a replacement payment or automatically refunds a capture. A lost cancel response is recovered through GET before retrying the same original cancellation.

Checkout now verifies and durably binds its provider account as well. Refund and cancellation workers reject a changed original account. A verified capture always enters payment reconciliation; if it arrives after a cancellation notice was queued, the stale notice is suppressed and administrators see the hold. The 45-second lease and five-failure policy are provisional operational settings. Local evidence is in `output/implementation/payment-cancellations-verification.json`; account-backed sandbox/3DS/native-return tests and production settlement remain release gates.

### SES email adapter

The typed SES adapter shares the fenced email worker and binds account/region/configuration-set identity across retries. It is exercised with intercepted AWS SDK requests; the running local worker still sends only to Mailpit. SES acceptance, uncertainty and rejection have distinct admin explanations, and SES attempts cannot use local capture reconciliation or retry. An internal SNS/SQS feedback adapter now binds immutable attempts and receipts, recovers verified acceptance, suppresses permanent bounces/complaints and adds admin feedback filters. It is verified offline and remains disabled in the local background worker. See [SES transport](docs/ses-email-transport.md) for implementation and remaining runtime/SQS-job/release work.

### SQS outbox relay

An internal SQS relay and recipient-planning consumer now share the existing notification guards. Queue pointers contain only event/publication IDs; token-fenced publication, duplicate-safe fanout, commit-before-acknowledgement and audited replay are implemented. Local runtime remains PostgreSQL polling plus Mailpit. See [SQS outbox](docs/outbox-sqs.md) for recovery behavior, offline evidence and remaining runtime/channel-worker gates.

### SQS email dispatch

An internal email relay/consumer now binds each queue pointer to one durable delivery attempt and SES configuration. Duplicate queue copies cannot reuse a send claim; pre-send crash retries and ambiguous sends remain separate. Admin diagnostics distinguish publish attempts from email-send attempts. Local runtime stays Mailpit-only. See [email queue behavior and release gates](docs/email-sqs.md).

Verified email identity safeguards and remaining settings/old-address notice work: [email identity security](docs/email-identity-security.md).

Shared website/mobile email settings, confirmation-code flow and remaining acceptance: [email settings](docs/email-settings.md).

Former-address security delivery and retention: [implementation and remaining lifecycle gaps](docs/former-email-notice.md).

Email send-time destination and restricted runtime checks: [verification scope](docs/email-send-destination.md).

Private message report intake and administrator review: [implementation and verification](docs/message-reporting.md).
