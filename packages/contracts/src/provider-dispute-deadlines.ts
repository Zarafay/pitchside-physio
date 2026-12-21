import { provisionalPolicy as policy } from "@pitchside/contracts/policies";
export const providerResponseStatuses = [
  "warning_needs_response",
  "needs_response",
  "appeal_needs_response",
] as const;
export type ProviderDeadlineState =
  "not_required" | "missing" | "scheduled" | `${number}h` | "overdue";
export const providerDeadlineReminderPhases =
  policy.providerDisputeReminderHours.map((hours) => `${hours}h`);
export function isProviderDeadlinePhase(value: string) {
  return value === "overdue" || providerDeadlineReminderPhases.includes(value);
}
export function providerDeadlineState(
  dispute: { status: string; evidence_due_at: string | Date | null },
  now: string | Date,
): ProviderDeadlineState {
  if (!(providerResponseStatuses as readonly string[]).includes(dispute.status))
    return "not_required";
  if (
    !dispute.evidence_due_at ||
    !Number.isFinite(+new Date(dispute.evidence_due_at))
  )
    return "missing";
  const remaining = +new Date(dispute.evidence_due_at) - +new Date(now);
  if (remaining <= 0) return "overdue";
  const hours = [...policy.providerDisputeReminderHours]
    .sort((a, b) => a - b)
    .find((hours) => remaining <= hours * 3600000);
  return hours ? `${hours}h` : "scheduled";
}
export const providerDeadlineLabels: Record<ProviderDeadlineState, string> = {
  not_required: "No evidence response currently requested by the provider",
  missing: "Response requested · deadline missing from provider snapshot",
  scheduled: `Response requested · deadline more than ${Math.max(...policy.providerDisputeReminderHours)} hours away`,
  ...Object.fromEntries(
    policy.providerDisputeReminderHours.map((hours) => [
      `${hours}h`,
      `Evidence response due within ${hours} hours`,
    ]),
  ),
  overdue: "Recorded evidence deadline passed · verify provider outcome",
};
