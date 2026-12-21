# Shared email capacity

SES notification dispatch reserves one recipient against a private account/region ledger in the same transaction that records its irreversible send boundary and provider attempt. Configuration sets and independent queue consumers share this allowance. The database derives essential/discovery class from the delivery's actual event; notification display categories cannot promote discovery into reserved capacity.

Quota unavailable, stale observation, rate exhaustion, daily exhaustion and restore holds stop new sends. A capacity wait returns the delivery to its queue with a due time, no send boundary and no admission charge. `attempts` remains the monotonic queue generation; `email_capacity_deferrals` excludes those waits from the six-attempt provider failure budget. Every consumed publication stays spent. The next due relay creates a new pointer even after more than six capacity waits.

An admitted ambiguous provider attempt remains charged and held for reconciliation. Explicit provider rejection also retains its conservative charge; a retry consumes another admission. Missing or expired leases cannot start a send. Profile destination, preferences and access are checked before capacity admission. Mailpit continues to capture local mail without pretending to use an SES account quota.

The ledger currently adds provider-observed daily usage to local admissions. This intentionally conservative calculation may double count locally observed traffic. Each admission scans a trailing 24-hour indexed window; sustained high-volume throughput is not yet proven. No raw OTP, email address or message payload belongs in the capacity ledger.

## Verified quota refresh

`createEmailCapacityRuntime` supervises a separate quota observer. A durable account/region lease permits one refresh at a time across processes. Each refresh verifies the configured AWS account and exact assumed IAM role through STS, then reads regional SES `GetAccount`. It never calls a send API. Local execution requires intercepted SDK HTTP; no cloud read is enabled by the local configuration.

The response must contain sending status, production-access status, a recognized enforcement status and complete numeric quota data. Disabled sending, shutdown or sandbox status makes the observation unusable for application sending. Allowances are rounded down and reported usage up. The documented unlimited daily quota sentinel is bounded by the explicit local policy. [AWS GetAccount](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_GetAccount.html) and [SendQuota](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendQuota.html) define those response fields.

Freshness starts at the database claim time, not at the completion of a delayed network response. Expired, duplicate and policy-rotated claims cannot replace a newer observation. Failed reads mark quota unusable without changing the previous successful observation's timestamps or numbers. Backoff and next due time survive process restart. Successful reads never enable an administratively disabled policy or clear its restore hold.

An owner-context local command configures account, region, dedicated observer role, explicit maximum/reserved capacity and refresh/freshness intervals:

```sh
PITCHSIDE_DB_CONTEXT=admin node --import tsx scripts/configure-email-capacity.ts policy.json
```

The command accepts only the strict fields in `emailCapacityPolicy`; configuration changes require a new verified observation before sends resume. Runtime and browser roles cannot write policy or observer tables. The runtime's narrowly scoped claim/finish functions are trusted internal-worker interfaces, not AWS attestations; no HTTP endpoint accepts caller-selected quota. Production deployment still needs separately reviewed IAM trust, compute and database process separation.

`infra/aws/email-capacity-observer.template.json` is an undeployed policy artifact for an existing dedicated role. It permits `ses:GetAccount` only in the stack's region and explicitly denies `ses:Send*`; it does not create credentials, trust or compute. [AWS's SES v2 authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_sesv2.html) specifies that GetAccount has no resource-level ARN restriction.

## Administrator diagnostics and expected monitoring

Migration 169 adds stable safe references and opt-in expected monitoring. Owner configuration enables monitoring; an already-configured policy with an observer is backfilled. The full-admin/MFA website queue (`/admin?tab=email_capacity`) and app staff workspace (`/admin/email-capacity`) expose read-only region, quota freshness, observer state and shared class headroom. Account IDs, IAM roles, claim tokens, admissions and provider payloads are excluded. Runtime callers use restricted diagnostic functions; browser and Auth roles cannot execute them or read the raw tables. Search, filters and bound cursor pagination use the existing audited admin queue boundary.

Capacity and observer incidents are separate. Enabled monitored policies get an initial 30-second completion grace. Missing, expired or overdue observers open an observer incident even without a send attempt. Migration 170 prevents a replacement claim from renewing that success deadline. Failed or unusable quota, expired observations, restore holds and daily exhaustion open capacity incidents; ordinary one-second rate pressure does not. Every observation locks the policy before taking its wall-clock snapshot. A start/idle heartbeat cannot recover an overdue observer, and disabled policies preserve prior incidents rather than declaring recovery. A newer valid successful check can recover an observer even when its daily allowance is exhausted; sending remains blocked by the separate capacity incident. Recovery is conservative during restore holds and invalid observation state.

The independent local monitor checks every five seconds; the background operational monitor also checks every 30 seconds. Per-policy lock/statement deadlines keep one busy policy from starving the others. Partial failures propagate a fixed error to supervision after other targets have been checked. The monitor never calls AWS or a send API. Existing incident lifecycle events provide deduplicated in-app/email notices, acknowledgement reminders, recovery and reopened cycles; local email evidence is captured only in Mailpit. A recovered capacity notice explicitly does not claim recipient delivery.

Class headroom follows the admission kernel and is shared, not additive. Diagnostic refresh does not alter quota or restore holds. The queue still calculates trailing-window aggregates and has not passed sustained high-volume load acceptance. No browser control can enable production sending.

## Remaining acceptance

- The observer runtime and owner configuration path are locally verified. No deployed observer, live-provider IAM acceptance or enabled production policy is installed. Quota-specific administrator diagnostics and expected-observer incidents are now locally verified; production monitoring remains unactivated.
- Supabase Auth now uses the local native PostgreSQL hook and encrypted queue. Secure two-address verification, replay/expiry, restricted worker execution and atomic shared SES recipient admission are verified. Local actual sends go only to Mailpit; Account/credential fencing and admitted-member races are verified; Auth-specific provider feedback and admin review are locally verified through migration 168; local key rotation and file-binding checks are verified through migration 172. External key custody/retirement and safe restored-queue reopening remain open. See [Auth email gateway](auth-email-gateway.md).
- Guest support SMTP is also local-only; all eventual production senders must share the enforced gateway.
- Restore snapshots preserve ledger state, but safe provider reconciliation and reopening after a restored snapshot are not implemented.
- Retention policy approval, ledger maintenance, sustained load, physical-device and actual-provider acceptance remain open.

No public deployment, real SES mail or cloud account mutation is authorized by this work. See `planning/shared-email-capacity.json` and the implementation verification records for the exact local evidence.
