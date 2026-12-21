import { pool, ensure } from "../db.ts";
import { booking } from "../domain.ts";
import type { User } from "../auth.ts";
import { preparePayment } from "./stripe-provider.ts";

/** Public configuration only. Never expose the server key or enable live mode. */
export function checkoutConfiguration(provider: string) {
  if (
    provider === "local_simulator" &&
    process.env.PAYMENT_PROVIDER === "local_simulator"
  )
    return { mode: "local_simulator", available: true };
  const key = process.env.STRIPE_PUBLISHABLE_KEY || "";
  if (
    provider === "stripe_test" &&
    process.env.PAYMENT_PROVIDER === "stripe_test" &&
    process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") &&
    /^acct_[A-Za-z0-9_]+$/.test(process.env.STRIPE_ACCOUNT_ID || "") &&
    /^pk_test_[A-Za-z0-9]+$/.test(key)
  )
    return { mode: "stripe_test", available: true, publishable_key: key };
  return {
    mode: provider,
    available: false,
    reason:
      "Checkout is unavailable. Your booking payment is not yet confirmed. Contact support or try again before it expires.",
  };
}

export async function prepareCheckout(u: User, id: string) {
  const b = await booking(pool, id, u);
  ensure(
    b.payer_id === u.id,
    403,
    "Only the assigned payer can start payment.",
  );
  const config = checkoutConfiguration(b.payment_provider);
  ensure(
    config.mode === "stripe_test" && config.available,
    503,
    "Stripe sandbox checkout is not configured for this booking.",
  );
  const result = await preparePayment(u, id);
  return { ...result, publishable_key: config.publishable_key };
}
