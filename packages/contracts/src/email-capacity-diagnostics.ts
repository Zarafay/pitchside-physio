export const capacityStates: Record<string, string> = {
  available: "Capacity available",
  rate_limited: "Short rate-limit wait",
  disabled: "Policy disabled",
  restore_hold: "Restore reconciliation hold",
  awaiting_observation: "Waiting for a verified check",
  clock_invalid: "Observation time is invalid",
  stale: "Quota data expired",
  daily_exhausted: "Daily allowance exhausted",
  rate_unavailable: "No sending rate available",
  identity_mismatch: "Observer identity mismatch",
  unavailable: "Provider check unavailable",
  invalid_response: "Provider response invalid",
  sending_disabled: "SES sending disabled",
  sandbox: "SES production access unavailable",
};
export const observerStates: Record<string, string> = {
  not_configured: "Monitoring not configured",
  missing: "Expected observer missing",
  expired: "Observer lease expired",
  overdue: "Successful check overdue",
  failed: "Latest check failed",
  checking: "Check in progress",
  awaiting: "First check pending",
  healthy: "Latest check completed",
};
export function capacityExplanation(row: any) {
  if (row.availability === "restore_hold")
    return "Sending stays on hold until provider reconciliation is completed through approved operations tooling.";
  if (row.availability === "disabled")
    return "This policy is disabled. A disabled policy does not prove observer recovery.";
  if (["available", "rate_limited"].includes(row.availability))
    return "Capacity at this snapshot. Every send still rechecks quota, current credentials and its delivery claim.";
  return "New SES sends wait for usable capacity. Existing uncertain sends remain held and are not automatically resent.";
}
export const capacityClasses = [
  ["auth", "Authentication"],
  ["essential", "Essential updates"],
  ["discovery", "Opportunity alerts"],
] as const;
