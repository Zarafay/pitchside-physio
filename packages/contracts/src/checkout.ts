export type CheckoutAttempt = {
  attempt_id: string;
  provider: "stripe_test";
  simulated: false;
  publishable_key: string;
  client_secret: string | null;
  status: string;
  amount: number;
  currency: string;
};
export type CheckoutRequest = (
  path: string,
  method?: string,
  body?: any,
) => Promise<any>;
export const awaitingProviderMessage =
  "Payment submitted. Waiting for verified confirmation. Keep this booking; do not create another payment.";

/** Only the shared backend's booking projection establishes a completed payment. */
export function paymentOutcome(b: { payment_status: string; status: string }) {
  if (b.payment_status === "review_required") return "review";
  if (b.payment_status === "paid") return "confirmed";
  if (b.status !== "awaiting_payment") return "closed";
  return "pending";
}

export function validateCheckoutAttempt(value: any): CheckoutAttempt {
  if (
    !value ||
    value.provider !== "stripe_test" ||
    value.simulated !== false ||
    !/^pk_test_[A-Za-z0-9]+$/.test(value.publishable_key) ||
    typeof value.attempt_id !== "string" ||
    !value.attempt_id ||
    !Number.isSafeInteger(value.amount) ||
    value.amount <= 0 ||
    value.currency !== "eur" ||
    ![
      "requires_payment_method",
      "requires_confirmation",
      "requires_action",
      "processing",
      "succeeded",
    ].includes(value.status) ||
    (!["processing", "succeeded"].includes(value.status) &&
      (typeof value.client_secret !== "string" ||
        !/^pi_[A-Za-z0-9_]+_secret_[A-Za-z0-9_]+$/.test(value.client_secret)))
  )
    throw new Error(
      "Checkout returned an invalid response. Refresh this booking before trying again.",
    );
  return value;
}

export async function startCheckout(request: CheckoutRequest, id: string) {
  return validateCheckoutAttempt(
    await request(`/v1/bookings/${id}/payment-intent`, "POST", {}),
  );
}

/** Expiry/permissions may change while card details are entered. Reuse the same attempt. */
export async function revalidateCheckout(
  request: CheckoutRequest,
  id: string,
  current: CheckoutAttempt,
) {
  const next = await startCheckout(request, id);
  if (
    next.attempt_id !== current.attempt_id ||
    next.amount !== current.amount ||
    next.currency !== current.currency ||
    next.publishable_key !== current.publishable_key ||
    (next.client_secret && next.client_secret !== current.client_secret)
  )
    throw new Error(
      "Checkout changed. Close the payment screen and refresh this booking.",
    );
  return next;
}

export async function submitCheckout(
  request: CheckoutRequest,
  id: string,
  current: CheckoutAttempt,
  present: (attempt: CheckoutAttempt) => Promise<"submitted" | "canceled">,
) {
  const next = await revalidateCheckout(request, id, current);
  if (["processing", "succeeded"].includes(next.status)) return "submitted";
  return present(next);
}
