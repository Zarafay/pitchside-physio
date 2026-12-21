# Resumable notification fanout

Migration 146 records recipient progress on each outbox event. The worker considers at most 100 distinct recipient UUIDs per transaction and commits inbox entries, channel intents, email transport bindings and progress together. A look-ahead recipient determines whether another batch is needed. Recipients are checked against current account, authority and notification eligibility before creating an entry; email/push dispatch retains its own current-authority checks.

The cursor is a UUID high-water key. Removing an earlier recipient from the audience cannot shift later recipients behind a positional offset. Skipped recipients also advance the cursor. Job matching now uses a set-based query at publication and a single-candidate predicate during delayed processing, avoiding a complete practitioner scan for each recipient.

`attempts` is the transport publication generation and advances on successful batches as well as failures. It is not the retry budget. `fanout_failures` separately holds an event after six consecutive failed batches; `fanout_batches` counts committed batches. Admin replay resets the failure budget and increments `replay_count` while preserving committed progress. Failed batch work is rolled back; earlier batches remain intact. Queue consumers fence stale generations and serialize concurrent processing on the outbox row.

An address-only invitation may gain an account after its original event finished. This intentional audience extension clears the cursor and increments the publication generation. The repeated owner/address intents retain their unique keys, while the new account receives its inbox entry even when its UUID sorts before the previous cursor. Audience removal does not reset progress.

Local polling commits one batch at a time, rotates processed events by their last batch time, and stops after 40 batches or a one-second cycle budget checked between batches. The budget is not a hard transaction deadline. SQS consumers process one batch per publication. Email routing only locks deliveries belonging to the current batch, plus any address-only invitation intent.

## Verified local workload

The maintained fanout suite publishes through the actual HTTP job API to 5,000 synthetic matching practitioners. A separate process logs in as `pitchside_api`, commits two batches, signals its checkpoint, and is terminated with `SIGKILL`. The test removes an earlier audience entry, changes six upcoming recipients' account/preferences/credentials/availability, races two consumers, retries an old publication and completes the remaining audience. It asserts exact recipient identities, one notification per recipient, 50 committed batches and 4,994 correctly bound email intents. Queue provider acceptance is intercepted; no external email is sent.

A separate 750-recipient case injects an email-binding constraint failure after six successful batches. Each failed batch rolls back its inbox/channel work, the sixth failure holds the event, and the actual admin replay endpoint completes the original audience without duplicates.

The local backup verifier compares populated partial cursors, batch/failure counts, generation fields, original audience, schema constraints, progress index and publication rows against a dump restored into a separate temporary database. This proves local snapshot restoration, not a production restore or provider acceptance. The verification script resumes the original fixture after comparison; it does not start runtime workers against the restored database.

## Remaining acceptance

N41 still requires a defined concurrent API workload, measured p95 queue/API latency and reserved capacity for security/payment/auth work while bulk discovery notifications are flowing. The 5,000-recipient test and single publication timing do not establish those guarantees. Live AWS queues/SES/SNS, physical Android/iOS delivery and a fresh complete regression pass remain separate release checks.

The cursor is a personal operational reference. All four new fields are explicitly unreviewed in the local provisional retention policy; no erasure execution or retention period is authorized by adding them.
