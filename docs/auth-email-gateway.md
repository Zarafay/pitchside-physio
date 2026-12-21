# Auth email gateway — local implementation

Supabase's native PostgreSQL `send_email` hook hands off credential emails in the Auth transaction. Only `supabase_auth_admin` can enqueue; browser roles and the application runtime cannot enqueue or directly mutate the queue. An Auth failure rolls back its queued mail. Hook success means durable handoff, not provider delivery. The hook replaces built-in SMTP while enabled. See the [Supabase hook contract](https://supabase.com/docs/guides/auth/auth-hooks/send-email-hook).

The local composition runs a separately scheduled and monitored `auth-email` task every second. It sends only to loopback Mailpit. There is no switch that enables real SES sending in the local worker. `support@example.test` remains the sender. The existing website and mobile verification/recovery screens consume the same six-digit codes.

## Payload and key handling

Each recipient's minimal payload is PGP encrypted with RSA-3072/AES-256 before persistence. PostgreSQL stores the public key; the private key resides in an ignored `.local/auth-email-keys/<key-id>.asc` file with mode 0600, inside a mode-0700 directory. `scripts/setup-auth-email.ts` runs with owner credentials and verifies an existing key instead of replacing it. A database dump contains no private decryption key. This does not protect against compromise of the worker host or Auth's own credential tables.

Private jobs retain user ID, action, timestamps and a SHA-256 request digest for exact replay detection. Raw OTPs, token hashes, recipients and bodies in this queue stay inside ciphertext and never enter the business outbox or quota receipts. Pending recipients also have a SHA-256 binding digest derived from address and token hash, used to compare against current Auth state without storing either raw value again. Successful, terminal, superseded, invalidated and expired deliveries lose ciphertext and the binding digest. Minimal job/receipt metadata and public-key records still require retention decisions. The worker verifies encrypted job, recipient ordinal, attempt-independent delivery identity, user, action and expiry bindings before provider IO.

An absent, unreadable or wrong private key surfaces a fixed operational error and leaves the message eligible for bounded retry. Corrupted or mismatched ciphertext becomes a terminal invalid-payload record. Never log key bytes, decrypted content, recipient addresses or provider error bodies. The fixed local application URL and validated Auth endpoint generate links; provider `site_url` metadata is unused. Recovery/invitation/magic-link redirects must match the local application origins or the app's `pitchside://auth/callback` destination.

## Local key rotation (migrations 171–172)

Owner-only tooling separates file preparation from database activation:

```sh
PITCHSIDE_DB_CONTEXT=admin node --import tsx scripts/rotate-auth-email-key.ts inspect
PITCHSIDE_DB_CONTEXT=admin node --import tsx scripts/rotate-auth-email-key.ts prepare
PITCHSIDE_DB_CONTEXT=admin node --import tsx scripts/rotate-auth-email-key.ts activate <prepared-key-id> <expected-current-key-id>
```

Preparation creates a unique RSA-3072 key, verifies the saved private file and synchronizes both file and directory before returning its reference. It never changes the active database key. Activation requires both prepared and currently registered private keys to be readable and correctly bound. It locks the settings row, compares the expected current key, then atomically registers the new public key, changes only the active key reference and records the previous/new references. Concurrent rotations from the same expected key cannot both win. Exact replay is recognized only while that rotation is still current; an old command cannot reactivate a superseded key. Disabled handoff, provider, scope and expiry configuration stay unchanged. CLI failure retains prepared/previous files for inspection and does not print underlying filesystem/SQL errors or key material.

Queued jobs retain their original key references and ciphertext. The worker can process old and new jobs concurrently without rewriting payloads. Descriptor-based loading rejects final symlinks, hard links, non-regular files, oversized/corrupt/encrypted private keys, unsafe permissions/ownership, invalid IDs and unsafe key directories. A claim includes a SHA-256 digest of its registered public key; the worker compares the loaded private key's public component before decrypting. A wrong valid key file is therefore a retryable key preflight failure, not a reason to discard valid ciphertext. A genuinely corrupt payload under the correctly bound key remains terminal. These checks assume a trusted worker host; they do not protect against an attacker controlling the same OS user or database owner. File and OpenPGP behavior follows [Node filesystem APIs](https://nodejs.org/api/fs.html) and [OpenPGP.js](https://docs.openpgpjs.org/).

Inventory returns key references, active state, encrypted-delivery counts and latest payload expiry. Zero pending ciphertext is **not permission to delete a key**: older backups can still contain encrypted jobs. This tooling never retires or removes production keys, and a PostgreSQL backup does not include the private key files. Production secret custody, key backup/retirement policy and safe restored sending remain separate release work. Local test-only keys are removed only after their exact disposable database fixtures are removed.

See `output/implementation/auth-email-key-verification.json` for the selected regression, CLI and populated restore evidence. No web/mobile key-activation endpoint or external secret provider was introduced.

## Delivery and shared quota

Supported actions are signup, invitation, magic link, recovery, email change, email verification and reauthentication. The configured secure-email-change flow requires two codes. Current-address `token` pairs with `token_hash_new`; new-address `token_new` pairs with `token_hash`, as documented by Supabase. Native end-to-end checks verify both codes against real local Auth.

The SES adapter uses the same account/region admission ledger as business notifications. All recipients in an Auth group reserve capacity atomically before any provider call. If the second recipient cannot fit, the first reservation rolls back, neither sends and capacity deferral consumes no failure attempt. Local SES tests use an intercepted adapter; no AWS request is issued.

After the send boundary, each member has its own outcome. A confirmed accepted member is never resent just because its partner failed. Explicit rejection permits bounded retry; uncertain acceptance is held and never automatically resent. Claims and completions are fenced by lease and attempt tokens. A newer request supersedes queued or claimed-but-unstarted older mail, including an explicitly rejected attempt waiting to retry. Already-started provider calls cannot be recalled.

## Account and credential changes

Before quota admission, the worker checks the current Auth user, profile access, destination and action-specific credential under the job's row lock. Missing, banned, deleted, closing, closed or suspended accounts suppress pending mail. Replaced or consumed credentials and changed destinations do the same. Recovery and magic links share Auth's recovery token, so a new request in one flow invalidates stale mail from the other. Adding or replacing a password invalidates pending credential mail, including passwordless accounts.

Auth and profile state changes run deferred constraint triggers before committing. They take the same job locks and purge invalidated ciphertext/binding digests. The sender reads Auth/profile state without acquiring those row locks; it does not reverse Auth's row-lock order. If account invalidation owns the job first, a waiting sender cannot start or charge quota. If a send boundary commits first, the provider outcome remains recordable, but an explicitly rejected attempt cannot requeue after invalidation. Rolling back either transaction also rolls back its queue changes and admissions. These commit/rollback orderings are covered by tests that observe actual PostgreSQL blocking, rather than timing assumptions.

The committed boundary returns exactly the delivery IDs and attempt tokens that remain eligible. The worker sends only those members, even if it had already decrypted and prepared both addresses. A code consumed during preparation therefore cannot leak through a stale in-memory recipient list. Accepted receipts can retain an invalidation marker when a user consumes the code before the provider completion is recorded; that marker alone is not a delivery failure.

The implementation follows Supabase's [current credential fields](https://github.com/supabase/auth/blob/master/internal/models/user.go), [mail action mapping](https://github.com/supabase/auth/blob/master/internal/api/mail.go) and [token hash generation](https://github.com/supabase/auth/blob/master/internal/crypto/crypto.go), with live local signup/recovery/email-change acceptance. Changes to the installed Auth token model require revalidation. Older pending queue rows without binding digests are conservatively suppressed (or held as ambiguous if already started) during migration; no guessed backfill or automatic resend occurs.

## Auth provider feedback (migration 168)

Auth SES attempts now carry `pitchside_family=auth`. The send boundary atomically journals the delivery, claim, provider scope, recipient digest and start time with quota admission. Recipient addresses, OTPs and message content are not stored in the Auth attempt/receipt journals. Immutable identities remain distinct from one-time response bindings. The native Auth worker still uses local Mailpit; SES transport and the shared feedback consumer are exercised only through intercepted SDK requests.

The existing account/topic/queue-verified SNS→SQS consumer routes normalized Auth events to a narrow runtime function. Unknown family tags are held, never retried against another journal. Auth and notification families share advisory locks and collision checks for both SES message IDs and SNS receipt IDs. Exact duplicates acknowledge only committed evidence; mismatches stay unacknowledged for redrive. A late HTTP response may bind an attempt identity but cannot bypass an expired lease. Authenticated feedback can reconcile uncertain acceptance, purge the payload and stop retry. Explicit rejection followed by provider evidence is held for review.

Seven event types are handled: Send, Delivery, DeliveryDelay, Bounce, Complaint, Reject and Rendering Failure. Severity does not regress when events arrive out of order. A permanent bounce or complaint suppresses future sends to that address before Auth quota admission, including independent old/new email-change recipients. Feedback remains bound to the original recipient digest if the Auth address changes. Closed reviews reopen on new adverse evidence, not exact duplicate feedback.

Provider acceptance, recipient-mail-server delivery and reading are distinct. The UI never treats delivery feedback as proof of inbox placement or reading. Event fields and correlation tags follow the official [SES event schema](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html) and [SendEmail API](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html).

Latest evidence: **164 selected checks across eight files**, actual web/Expo-browser MFA and review actions, workspace types, mobile lint, web build and Android/iOS/web JavaScript export passed. The populated snapshot contains three Auth jobs/deliveries, two attempts/receipts and one review at snapshot time; state, functions, ACLs and triggers matched in an isolated restore. Restored sending and physical native devices were not tested. See `output/implementation/auth-email-feedback-verification.json`. Retention inventory includes the new tables/fields with prior decisions preserved; remaining decisions are unreviewed.

## Local operation and remaining work

The full-admin Auth email queue is available at `/admin?tab=auth_email` on the website and `/admin/auth-email` in the app's staff workspace. Both use the same paginated API and revision-fenced command. The queue returns fixed diagnostic fields only: no recipient, OTP, token/hash, encrypted payload, key ID, provider scope/ID or attempt token. It distinguishes provider acceptance from inbox delivery. Department-only staff do not have access.

“Check queued email sooner” advances a delayed group's normal worker check, at most twice per group. It never resets attempts or expiry, recreates a purged payload, bypasses shared capacity, or sends directly. Two-address changes remain grouped and the worker checks current eligibility again. Failed/uncertain reviews and adverse provider feedback can be closed; closure records an audit receipt without changing the delivery status or claiming delivery. A member may need to request a fresh code after the underlying problem is resolved. Exact request replay does not create a second receipt; changed commands and stale revisions are rejected.

The mutation runs through a narrow security-definer function. Runtime access to the underlying Auth queue and review receipts remains read-only. The function checks the live full-admin profile and verified MFA session, then checks session revocation and wall-clock expiry again after lock waits. Worker/invalidation transitions advance the group's revision. Admin export includes only their own safe review receipt fields; free-text review reasons are operational data and must not contain codes or personal details. Retention remains provisional and these new fields are included in the inventory for review.

The existing operational monitor now observes blocked Auth mail and overdue queue work. Incidents use the established in-app/email alert and recovery paths, with a link to the Auth queue on web and mobile. Recovery means the monitored condition cleared; a closed review does not imply delivery. Local emails remain captured in Mailpit.

`scripts/start-local.sh` registers/verifies the key after database migrations. Existing environments need `PITCHSIDE_DB_CONTEXT=admin npx tsx scripts/setup-auth-email.ts` before activating the configured hook. Supabase must restart after hook configuration changes; its default stop preserves the database backup. Do not use a destructive reset or remove the private key to repair a delivery problem.

Enabled tokenless built-in security notifications are not implemented by this hook; the local Auth configuration leaves them disabled. Existing application security events use the business notification system. Any additional built-in notification action needs a deliberate handler before it is enabled.

Release work remains: production key custody, approved rotation/retirement policy and external secret storage, restored-queue reconciliation before reopening real mail, guest sender integration, sustained-load and live-provider/native-device acceptance. A snapshot restore check cannot prove safe resumed sending. Full erasure/retention maintenance remains separate unfinished work. No public deployment or live email is part of this increment.
