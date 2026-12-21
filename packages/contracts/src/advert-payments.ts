export const advertOrderFilters = [
  ["all", "All payments"],
  ["review", "Needs review"],
  ["paid", "Payment received"],
  ["unpaid", "Not yet paid"],
  ["published", "Published"],
] as const;
export const advertEventFilters = [
  ["review", "Needs review"],
  ["all", "All events"],
  ["pending", "Waiting"],
  ["processed", "Processed"],
  ["ignored", "Ignored"],
] as const;
export function advertPaymentState(a: any) {
  if (a.published_at)
    return {
      label: "Published",
      tone: "success",
      body: "Payment received. This advert period was published.",
    };
  if (a.captured_at)
    return {
      label: "Payment received · review needed",
      tone: "warning",
      body: a.finance
        ? "Payment was received, but the advert could not be published. Reconcile the captured payment before arranging another charge."
        : "Your payment was received, but the advert could not be published. Contact support before starting another payment.",
    };
  if (a.status === "review_required")
    return {
      label: "Needs review",
      tone: "warning",
      body: "We need to reconcile this payment attempt. Do not start another payment until it has been reviewed.",
    };
  if (a.status === "cancelled")
    return {
      label: "Cancelled",
      tone: "muted",
      body: "This payment was cancelled and the advert was not published.",
    };
  if (a.provider_status === "requires_payment_method" && a.status === "pending")
    return {
      label: "Payment needed",
      tone: "warning",
      body: "No successful payment has been recorded. The advert has not been published.",
    };
  return {
    label: "Awaiting confirmation",
    tone: "muted",
    body: "Payment and publication are not yet confirmed. Refresh to check the latest status.",
  };
}
export function advertEventLabel(type: string) {
  return (
    (
      {
        "refund.created": "Refund created",
        "refund.updated": "Refund updated",
        "refund.failed": "Refund failed",
        "payment_intent.succeeded": "Payment received",
        "payment_intent.payment_failed": "Payment unsuccessful",
        "payment_intent.processing": "Payment processing",
        "payment_intent.requires_action": "Payment authentication needed",
        "payment_intent.canceled": "Payment cancelled",
      } as Record<string, string>
    )[type] || "Provider update"
  );
}
export const advertMoney = (value: number) =>
  new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" }).format(
    value / 100,
  );
export const advertWhen = (value: string | null) =>
  value
    ? new Date(value).toLocaleString("en-IE", {
        timeZone: "Europe/Dublin",
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "Not yet";
export const advertRecoveryForms = {
  refund: {
    endpoint: "recover-event",
    title: "Recover a refund update",
    description:
      "Retrieve the exact refund event for this instruction. If its mapping is missing, use the original refund.created event. This imports evidence for processing; it never sends another refund or clears a review hold.",
    unavailable:
      "Refund event recovery needs a submitted instruction and configured sandbox access.",
    action: "Retrieve refund event",
    busy: "Retrieving refund event…",
  },
  event: {
    endpoint: "recover-event",
    title: "Recover a missing event",
    description:
      "Retrieve the exact event from the configured provider account. This imports evidence for processing; it does not retry a charge or clear a review hold.",
    unavailable:
      "Recovery needs a bound provider payment and configured sandbox access.",
    action: "Retrieve provider event",
    busy: "Retrieving event…",
  },
  creation: {
    endpoint: "reconcile-creation",
    title: "Recover original payment mapping",
    description:
      "Use the original payment_intent.created event. Its creation request must match this order. This reconnects the original payment; it does not create or confirm a charge, publish the advert, or clear a review hold.",
    unavailable:
      "Creation recovery needs an unresolved original checkout, no active checkout work, and configured sandbox access.",
    action: "Verify original creation",
    busy: "Verifying creation…",
  },
} as const;

export function advertRefundLabel(status: string) {
  return (
    (
      {
        queued: "Instruction recorded",
        cancelled: "Unsent instruction cancelled",
        dispatching: "Submitting refund",
        uncertain: "Response uncertain · needs reconciliation",
        pending: "Refund pending",
        requires_action: "Provider follow-up required",
        succeeded: "Refund confirmed by provider",
        failed: "Refund failed",
        canceled: "Provider refund cancelled",
        review: "Refund needs finance review",
      } as Record<string, string>
    )[status] || "Refund status unavailable"
  );
}
