import { DateTime } from "luxon";
export const replacementAcknowledgements = {
  authority_confirmed:
    "I am authorised to arrange replacement cover for this fixture.",
  payer_acknowledged:
    "I am the initial payer and completer for this new request. The original payer is not automatically reassigned.",
  original_review_acknowledged:
    "I understand an active original booking enters cancellation review with any unpaid payout held. An already cancelled booking keeps its settlement. Replacement payment and any original refund are separate.",
} as const;
export function replacementFormValues(t: any) {
  const local = (v: string) => DateTime.fromISO(v).setZone("Europe/Dublin");
  return {
    ...t,
    organisation_id: "personal",
    organisation_label: "Myself",
    cover_type: "fixture",
    date: local(t.starts_at).toFormat("yyyy-MM-dd"),
    start: local(t.starts_at).toFormat("HH:mm"),
    end: local(t.ends_at).toFormat("HH:mm"),
    arrival: local(t.arrival_at).toFormat("HH:mm"),
    budget: t.budget == null ? "" : String(t.budget / 100),
    contact_name: "",
    contact_phone: "",
  };
}
export function replacementDetails(
  c: any,
  key: string,
  ack: Record<string, boolean>,
) {
  return {
    original_booking_id: c.original_booking_id,
    schedule_version: c.schedule_version,
    request_key: key,
    authority_confirmed: ack.authority_confirmed === true,
    payer_acknowledged: ack.payer_acknowledged === true,
    original_review_acknowledged: ack.original_review_acknowledged === true,
  };
}
