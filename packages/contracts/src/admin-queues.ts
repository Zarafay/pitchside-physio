import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
export const adminQueueDefinitions = {
  bank_payout_scans: {
    label: "Payout discovery",
    filters: [
      ["attention", "Needs attention"],
      ["all", "All accounts"],
      ["active", "Scanning"],
      ["completed", "Completed scans"],
    ],
  },
  bank_payouts: {
    label: "Bank payouts",
    filters: [
      ["attention", "Needs attention"],
      ["all", "All bank payouts"],
      ["failed", "Failed payouts"],
      ["pending", "Pending or in transit"],
      ["paid", "Provider reports paid"],
      ["canceled", "Canceled"],
    ],
  },
  transfers: {
    label: "Practitioner transfers",
    filters: [
      ["attention", "Needs attention"],
      ["all", "All instructions"],
      ["held", "Needs reconciliation"],
      ["queued", "Queued or processing"],
      ["submitted", "Provider accepted"],
      ["reversed", "Reversed transfers"],
    ],
  },
  connect_accounts: {
    label: "Payout accounts",
    filters: [
      ["attention", "Needs review"],
      ["all", "All payout accounts"],
      ["creation", "Unconfirmed setup"],
      ["sync", "Failed refresh"],
      ["linked", "Linked accounts"],
    ],
  },
  email_capacity: {
    label: "Email capacity",
    filters: [
      ["all", "All sending policies"],
      ["attention", "Needs attention"],
      ["available", "Capacity available"],
      ["disabled", "Disabled"],
    ],
  },
  auth_email: {
    label: "Auth emails",
    filters: [
      ["attention", "Needs review"],
      ["all", "All Auth emails"],
      ["queued", "Queued"],
      ["sending", "Sending"],
      ["accepted", "Provider accepted"],
      ["closed", "Review closed"],
      ["inactive", "Expired or invalidated"],
    ],
  },
  guest_email: {
    label: "Guest enquiry emails",
    filters: [
      ["attention", "Needs review"],
      ["all", "All guest emails"],
      ["queued", "Queued"],
      ["sending", "Sending"],
      ["accepted", "Accepted locally"],
      ["closed", "Review closed"],
      ["suppressed", "Suppressed"],
      ["verification", "Verification codes"],
      ["update", "Reply and status updates"],
    ],
  },
  contacts: { label: "Contact enquiries", filters: [["all", "All enquiries"]] },
  incidents: {
    label: "Operational incidents",
    filters: [
      ["attention", "Open or acknowledged"],
      ["open", "Needs acknowledgement"],
      ["acknowledged", "Acknowledged"],
      ["recovered", "Recovered"],
      ["all", "All incidents"],
    ],
  },
  file_cleanup: {
    label: "Private file cleanup",
    filters: [
      ["attention", "Needs attention"],
      ["active", "Queued or in progress"],
      ["all", "All cleanup records"],
      ["removed", "Removed"],
    ],
  },
  payouts: {
    label: "Payouts",
    filters: [
      ["attention", "Needs attention"],
      ["all", "All eligible booking records"],
      ["pending", "Pending"],
      ["paused", "Paused"],
      ["paid", "Paid"],
    ],
  },
  completion_reviews: {
    label: "Completion reviews",
    filters: [["all", "Awaiting completion review"]],
  },
  payments: {
    label: "Provider payments",
    filters: [
      ["attention", "Review, failure or cancellation"],
      ["cancellation", "Expired checkout cancellations"],
      ["all", "All attempts"],
      ["succeeded", "Succeeded"],
      ["processing", "Processing"],
    ],
  },
  provider_events: {
    label: "Provider events",
    filters: [
      ["attention", "Pending or review"],
      ["all", "All events"],
      ["review", "Review required"],
      ["processed", "Processed"],
      ["ignored", "Ignored"],
    ],
  },
  messages: {
    label: "Message moderation",
    filters: [["all", "Awaiting moderation"]],
  },
  cases: {
    label: "Cases",
    filters: [
      ["attention", "Open or reviewing"],
      ["all", "All cases"],
      ["open", "Open"],
      ["reviewing", "Reviewing"],
      ["resolved", "Resolved"],
      [
        "provider_due",
        `Provider evidence due within ${Math.max(...policy.providerDisputeReminderHours)} hours`,
      ],
      ["provider_overdue", "Provider evidence deadline passed"],
      ["provider_missing_deadline", "Provider response missing a deadline"],
    ],
  },
  deliveries: {
    label: "Notification deliveries",
    filters: [
      ["attention", "Failed or uncertain"],
      ["all", "All deliveries"],
      ["feedback", "Provider feedback"],
      ["failed", "Failed"],
      ["ambiguous", "Uncertain acceptance"],
      ["queued", "Queued"],
      ["sending", "Sending"],
      ["accepted", "Accepted"],
      ["suppressed", "Suppressed"],
      ["unsupported", "Unsupported channel"],
    ],
  },
  outbox: {
    label: "Event failures",
    filters: [
      ["all", "All unresolved failures"],
      ["dead_letter", "Held for review"],
      ["retrying", "Retry scheduled"],
    ],
  },
  reviews: {
    label: "Review moderation",
    filters: [["all", "Awaiting moderation"]],
  },
  audit: { label: "Audit history", filters: [["all", "All audit entries"]] },
} as const;
export type AdminQueue = keyof typeof adminQueueDefinitions;
export const adminQueueNames = Object.keys(
  adminQueueDefinitions,
) as AdminQueue[];
export const adminQueuePageSize = 25;
