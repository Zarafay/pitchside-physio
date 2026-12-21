// Parse decimal currency without floating-point rounding or permissive Number()
// forms such as exponent notation. The API accepts positive integer cents.
export function advertRefundCents(value: string): number | null {
  const match = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const cents =
    Number(match[1]) * 100 + Number((match[2] || "").padEnd(2, "0"));
  return cents > 0 && cents <= 2147483647 ? cents : null;
}

export type AdvertRefundAction = "record" | "cancel" | "dispatch" | "refresh";
export const advertRefundActions = {
  record: {
    title: "Record a refund instruction",
    description:
      "Reserve part or all of the available amount. Recording an instruction does not send money. Submit it separately after reviewing the instruction.",
    button: "Record instruction",
  },
  cancel: {
    title: "Cancel an unsent instruction",
    description:
      "Release this reserved amount. Only an instruction that has never started processing can be cancelled here.",
    button: "Cancel unsent instruction",
  },
  dispatch: {
    title: "Submit this refund",
    description:
      "Send this recorded amount to the original payment method. Retrying uses the same instruction and provider idempotency key. Never record a replacement while the outcome is uncertain.",
    button: "Submit recorded refund",
  },
  refresh: {
    title: "Check provider status",
    description:
      "Retrieve the current status of the existing refund. This does not create another refund.",
    button: "Check refund status",
  },
} as const;
