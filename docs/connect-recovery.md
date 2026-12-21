# Payout account recovery — local implementation

Migrations 100–101 add administrator recovery for the sandbox Connect readiness workflow. Web: `/admin?tab=connect_accounts`. Mobile: Inbox → Payout accounts, backed by the same API. Development and all verification remain local.

An unconfirmed creation attempt can be linked only after a read-only provider lookup verifies the original local setup metadata, expected account ID, configured platform, Irish country and Express account type. The account creation timestamp and original idempotency identity remain intact. No replacement account is created, including after the 23-hour safety cutoff. A previously bound account cannot be replaced. The resulting mapping schedules a separate current-provider refresh; it does not set ready, transfer funds or pay out.

A failed or exhausted refresh can be retried at most three times manually per account. Each retry resets the bounded automatic cycle and invalidates previous readiness. Live creation/sync leases prevent operator changes. A suspended subject’s financial mapping may be recovered, but the worker still refuses to refresh or enable that subject.

Commands require a current administrator role and verified MFA session. Those are checked before and after external provider work. Account revisions fence intervening changes, and immutable command receipts make retries idempotent. Receipt and revision preflight reads use one consistent snapshot, preventing concurrent duplicates from being incorrectly rejected as stale. Profile locks precede account locks. Account changes, callback invalidation receipts, operation receipt and audit entry commit atomically.

Queues and recovery histories use bounded, scoped-cursor pagination, including beyond 100 records. Projections omit provider account IDs, bank details, tokens, links and raw provider responses. Candidate IDs are sent only to the local API for verification and stored in the private financial mapping; receipts contain a hash, fixed reason code and safe outcome. There is no free-text recovery note. Account exports include the subject’s or operator’s own recovery receipts without the other actor’s identity. Account closure declares retained operator recovery receipts for financial audit review. Closed actors cannot insert new receipts.

Verification artifacts:

- `output/implementation/connect-recovery-verification.json` — final targeted checks, limitations and evidence paths.
- `output/implementation/connect-recovery-populated-restore.json` — same-snapshot database restore with one account and one operation receipt; full receipt digest, constraints, grants, indexes and revision trigger/function compared.
- `output/implementation/connect-recovery-ui-evidence.json` — two actual local UI retry receipts, one from web and one from mobile browser rendering.
- `output/design/connect-recovery-web.jpg` and `connect-recovery-mobile.jpg` — inspected screens.

Provider reconciliation is tested with an injected offline provider using real database transactions. Actual Stripe sandbox credentials/account access acceptance is still outstanding. The browser checks do not establish native-device acceptance. Connected-account offboarding, transfers and bank payout lifecycle remain separate unfinished work; the complete production goal is not achieved by this increment.
