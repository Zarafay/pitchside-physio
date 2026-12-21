export const supportStatuses = [
  "open",
  "in_progress",
  "waiting_on_requester",
  "resolved",
] as const;
export const supportStatusLabels: Record<
  (typeof supportStatuses)[number],
  string
> = {
  open: "Received",
  in_progress: "In progress",
  waiting_on_requester: "Waiting for your reply",
  resolved: "Resolved",
};
export const supportPolicyVersion = "draft-support-lifecycle-v1";
export const supportCaseFilters = [
  ["all", "All cases"],
  ["open", "Unresolved"],
  ["received", "Received"],
  ["in_progress", "In progress"],
  ["waiting_on_requester", "Awaiting reply"],
  ["resolved", "Resolved"],
] as const;
export function supportStatusText(status: string, manager = false) {
  return status === "waiting_on_requester" && manager
    ? "Waiting for requester reply"
    : supportStatusLabels[status as keyof typeof supportStatusLabels] || status;
}
export const supportDateTime = (value: string) =>
  new Date(value).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    timeZoneName: "short",
  });
export function supportResponseText(c: {
  status: string;
  can_manage?: boolean;
  response_paused?: boolean;
  response_due_at?: string | null;
}) {
  if (c.status === "resolved")
    return "Response tracking finished for this case.";
  if (c.status === "waiting_on_requester")
    return c.can_manage
      ? "Waiting for the requester. Their next reply starts a new team response phase."
      : "Waiting for your reply. The team response clock starts again when you reply.";
  if (c.response_paused)
    return "Response clock paused while this conversation is closed. Reopening keeps the remaining time.";
  if (c.response_due_at)
    return `Team response target: ${supportDateTime(c.response_due_at)}. Provisional target, not a guaranteed response time.`;
  return "Response tracking is being prepared.";
}
