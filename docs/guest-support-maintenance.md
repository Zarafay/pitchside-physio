# Guest access maintenance (local)

Migration 98 adds a bounded database capability called by the existing 60-second `rate-maintenance` worker. It operates on technical access credentials and delivery snapshots. It does not delete contact enquiries, guest messages, consent, support transitions or staff operation receipts.

The private singleton policy is administrative-only and explicitly provisional (`draft-guest-technical-retention-v1`). Its defaults are:

| Record | Action | Default eligibility |
| --- | --- | --- |
| Guest session | Clear bearer-secret hash; retain session ID and timestamps for message attribution | Session expired more than one day ago |
| Unknown-contact verification decoy | Delete abandoned request and its request hash | Expired more than seven days ago, never sent or verified, no session, preference, delivery or operation receipt references |
| Verification email snapshot | Clear Message-ID, content hash and local capture ID | Accepted/suppressed, or failed/ambiguous with a closed operator review; latest relevant timestamp older than 30 days |
| Enquiry-update email snapshot | Clear recipient, Message-ID, content hash and local capture ID | Same settled-state and 30-day rule |

Proof identifiers and verification/consent dates remain: expiry of the one-time code must not silently cancel the mailbox proof used by subsequent replies. A new mailbox verification still creates a new session. Decoy request-ID replay is bounded by the seven-day retention period. Contact-linked proof request IDs remain intact.

Unresolved failed/ambiguous snapshots, queued/sending mail, current leases and recent send/reconciliation/closure evidence remain held. Snapshot redaction preserves original delivery state; it never converts uncertainty into success. Constraints prevent a removed snapshot from being repopulated. Code recovery continues to require a fresh user-requested verification.

Each phase takes at most 100 records, using row locks with `SKIP LOCKED`. A transaction-level advisory lock prevents overlapping sweeps. Runtime calls have a 500ms lock timeout and a three-second statement timeout. Redactions and aggregate completion counters commit atomically. Only the restricted function may perform retirement/deletion; the API role cannot directly delete credentials, alter retention policy or write redaction timestamps. Browser database roles cannot invoke the function or read the policy. The existing worker-health monitor reports failures; the policy's completion timestamp and counters provide durable, content-free evidence.

This is not a complete data-erasure policy. Approved retention for contact identity, messages, consent and immutable receipts; legal-hold handling; assisted guest erasure; and external email-provider/capture retention remain release work. Defaults are local provisional configuration, not a claim of legal compliance. Local Mailpit capture files are independent of database snapshots; test captures are removed by their exact test cleanup.

Maintained tests cover active/expired access, preserved replies and consent, all settlement states, recent evidence holds, per-phase limits, replay, permission boundaries, competing sweeps, locked rows, transaction rollback and prevention of snapshot refill. Backup validation includes policy rows, constraints, privileges, redacted records and the maintenance function. Evidence is recorded in `output/implementation/guest-maintenance-verification.json`.
