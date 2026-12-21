# Account erasure — implementation boundary

This is the next engineering design, not a shipped erasure feature or an approved retention policy. Existing account closure disables access and removes selected personal state; it explicitly retains other records. `deletionHolds()` still returns `erasure_available: false`, and `account.deletion_completed` has no producer. Do not relabel `account.closed` as erasure completion.

The current schema inventory was read from the local migration-145 database using `scripts/audit-retention-schema.ts`. It contains 126 application tables and 201 foreign keys. Ninety-three tables have a reverse foreign-key association with `public.profiles` or `auth.users`; 33 do not. These are associations, not ownership determinations. The inventory reads catalogue metadata and the migration ledger in one read-only snapshot, with no account row reads. It records schema and closure-function hashes in `output/implementation/retention-schema-inventory.json`. Run it with:

```sh
PITCHSIDE_DB_CONTEXT=admin node_modules/.bin/tsx scripts/audit-retention-schema.ts
```

The inventory reader now casts foreign-key name arrays to PostgreSQL `text[]` and rejects malformed metadata. This corrects 197 falsely unlinked UUID fields across 98 tables; it changes no account rows or ownership decisions. The provisional policy was explicitly rebound as `local-provisional-v3` after verifying all other inventory metadata and policy decisions unchanged; see `output/implementation/retention-array-policy-rebase.json`.

The initial inventory leaves every erasure decision unreviewed. The separate provisional policy now classifies five inspected system-only tables (24 fields): migration ledger, enforced runtime identity, password-risk thresholds, push freshness policy and guest-maintenance configuration/aggregate counters. A further provisional review covers seven owner-only tables (35 fields): account exports, sanitized profile photos, availability, saved jobs, per-user message read receipts, transient password-risk state and credential eligibility memory. Current closure functions/triggers already remove these rows, and the catalogue has no incoming foreign keys to these seven tables. Their draft outcome is whole-row erasure only for the verified subject after closure/freeze boundaries. Proposed selector/handler references remain unimplemented. This review does not cover copied data in events, audit, provider systems, downloaded exports or backups. See `output/implementation/retention-owner-state-review.json`. Other personal/shared state remains unreviewed. A zero candidate count, lack of a foreign key, `ON DELETE CASCADE`, or an existing closure function must never authorize deletion.

The implemented coverage preflight in `apps/api/src/retention-policy.ts` requires one decision for every table scope, column and each of seven external surfaces. It rejects missing/duplicate/unknown entries, schema fingerprint drift, unfinished decisions, inconsistent non-subject scopes, missing retention review cadence and executable SQL supplied as a selector. Handler/selector names are references only; no executor resolves them yet. Valid coverage is **not** administrator approval, identity proof, legal adequacy or execution authorization.

`planning/retention-policy.local.json` is the editable provisional draft. To validate it against freshly read catalogue metadata, run:

```sh
PITCHSIDE_DB_CONTEXT=admin node_modules/.bin/tsx scripts/validate-retention-policy.ts
```

Exit code 1 currently means required decisions remain unresolved; detailed paths are saved in `output/implementation/retention-policy-validation.json`. `--init` creates a wholly unreviewed draft only when the draft file does not exist and refuses to overwrite existing decisions. The preflight never prints policy values or writes database rows. Its fingerprint covers inventoried columns, types, nullability, RLS flags and FK associations; a future executor must additionally bind reviewed handlers, relevant function/trigger/constraint definitions and current authority. This is not a complete DDL fingerprint or a substitute for runtime checks.

## Data paths the executor must cover

| Surface | Current source evidence | Required erasure handling |
| --- | --- | --- |
| Profile, credentials, photo, device registrations, sessions | `account-closure.ts`, `private.freeze_closing_account`, `private.finish_account_closure` | Preserve the existing freeze/cleanup race boundaries. Verify the resulting Auth and storage state; an HTTP success alone is not a completion receipt. |
| Shared fixtures, bookings, payments, quotes, applications, disputes and reviews | Explicit projections in `account-export.ts`; current `deletionHolds()` | Separate personal content from participant/financial references. Never cascade-delete another participant's history. Each retained field needs a stated purpose and policy version. |
| Message text, evidence, guest staff replies, review notes, security public responses | Export projections, `security_activity_reports`, `security_activity_transitions` | Address each content-bearing field and copied content, including version histories. Append-only evidence needs a dedicated authorized redaction operation with a minimal receipt; ordinary runtime update permission must not be widened. |
| Outbox and audit | `private.outbox.recipient_ids`, `actor_id`, `resource_id`, `metadata`; `private.audit.actor_id`, `resource_id`, `detail` | Polymorphic IDs and recipient arrays have no complete FK ownership graph. Review event families explicitly; remove or minimize subject content without changing another recipient's valid record. Coordinate with publication and dispatch locks. |
| Email delivery history and suppression | `account-export.ts`; `private.email_suppressions.email`; `private.email_provider_attempts` | Separate content/address retention from suppression needed to prevent further delivery. A queued ordinary notification must not repopulate cleared personal data. Track any provider-held copy separately. |
| Guest enquiries and email challenges | `private.support_contacts`; guest challenge/session/preference tables | An account email match is not identity proof for a separate guest enquiry. Require the existing guest proof or an assisted scoped identity decision. Do not automatically attach or erase another person's enquiry. |
| Payment provider callbacks and recovery | Provider event payloads, platform/account/object IDs and recovery receipts | Preserve settlement correlation and late financial truth while minimizing unnecessary personal fields. Handle provider deletion/offboarding separately from local closure. No invented retention duration or automatic provider deletion. |
| File cleanup queues and object storage | `private.case_file_cleanup.storage_path`; closure storage checkpoint | A queued deletion is not proof of absent bytes. Include original files, replacements, failed scans, exports and derivatives; retry exact paths and verify absence. |
| Auth, logs, external providers and backups | Outside the application table inventory | Require separate inventories and adapter receipts. Restore suppression must be applied before a restored database can serve traffic or dispatch messages. A tombstone only inside the old backup cannot protect a later restore. |

The metadata report deliberately also lists harmless text configuration columns. It is a review shortlist, not a personal-data classifier. Likewise, an actor FK may describe administrative work rather than ownership of the containing record.

## Proposed execution contract

1. **Inventory and decide.** Produce a subject-scoped manifest with explicit selectors and per-field outcomes: erase, redact, retain until a policy deadline, or retain under a recorded hold. Store the policy version, schema fingerprint, decision actor and expiry. Do not store raw personal content in the manifest. Unknown columns, unresolved polymorphic references, unresolved external surfaces or missing decisions prevent execution readiness.
2. **Review and freeze.** Require fresh full-admin MFA and the appropriate verified subject request. Reread obligations under the existing closure locks; a historical zero count is insufficient. Freeze new personal writes and revoke access before cleanup. Account closure and financial retention remain separate outcomes.
3. **Execute resumably.** Claim bounded, leased stages with immutable attempt IDs. Use narrowly granted server operations for content redaction. Maintain deterministic lock ordering with export, storage, notifications and payment reconciliation. A lost response must resume the same stage, not repeat an irreversible external command under a new identity.
4. **Verify each surface.** Verify absent/redacted local content, Auth access removal, object absence and provider outcomes against the approved manifest. Recheck schema and policy before every stage and finalization. Record minimal hashes/counts, never a second copy of erased data. Failed/ambiguous stages stay pending and visible to administrators.
5. **Protect restoration.** Maintain a separately recoverable suppression ledger with bounded subject identifiers and completion revision. Restore tooling must import and apply newer records before opening access or workers. Test a backup taken before erasure, not only a backup taken afterward.
6. **Notify accurately.** `account.deletion_completed` may be emitted only after all approved erasure stages and restore protection are verified. Its receipt must list the actual completed scope and remaining retention exceptions; it must not claim that retained financial records or provider copies were deleted. The closed user's receipt needs a bounded private delivery address and the same exact-envelope/current-state delivery checks as closure receipts. In-app delivery is unavailable after access removal; record channel applicability rather than fabricate delivery. Retries and expired receipt addresses need explicit administrator outcomes.

Proposed states are `review_required → ready → running → verifying → completed`, with `held`, `retry_pending` and `failed` outcomes. These are design names only; no migration or endpoint currently implements them. Readiness must expire on policy/schema changes or changed obligations. A complete decision manifest is required even when the account has no bookings.

## Acceptance evidence needed before enabling erasure

- Seed distinctive subject markers across content, metadata, mail, files and history. Verify approved markers disappear while counterparties and retained financial references remain intact.
- Exercise both race orders for closure versus uploads, queued notification dispatch, exports, consent changes, late provider events and review writes. Recheck current session/MFA after waits.
- Inject failure before and after each external side effect; prove idempotent recovery, bounded retries, no premature completion event and no new untracked copies.
- Reject stale policy/schema versions, incomplete field decisions, expired review, wrong subject, delegated/non-MFA authority and changed obligations through mounted HTTP and direct runtime SQL boundaries.
- Restore a populated pre-erasure backup and prove suppression/redaction runs before access or notification workers become available. Include storage restoration separately.
- Verify web/mobile owner status and administrator review/retry flows, exact local email captures, export scope, full regression and cleanup. Local adapter evidence does not certify an external provider's actual erasure.

Business retention periods and any exceptions remain configurable provisional decisions. This document supplies no legal conclusion, approves no irreversible external action and authorizes no deployment.
