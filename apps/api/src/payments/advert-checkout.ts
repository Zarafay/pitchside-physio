/** Explicitly separate the currently implemented local advert simulator from
 * provider checkout. A configured booking provider does not enable adverts. */
export function advertCheckoutConfiguration() {
  if (
    process.env.APP_ENV === "local" &&
    process.env.PAYMENT_PROVIDER === "local_simulator"
  )
    return { mode: "local_simulator", available: true } as const;
  return {
    mode: "unavailable",
    available: false,
    reason:
      "Advert payment is unavailable. Your advert has not been published. Try again later or contact support.",
  } as const;
}
