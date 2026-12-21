import { afterEach, describe, expect, it, vi } from "vitest";
import {
  paymentOutcome,
  startCheckout,
  submitCheckout,
  validateCheckoutAttempt,
} from "../packages/contracts/src/checkout.ts";
import { checkoutConfiguration } from "../apps/api/src/payments/checkout.ts";
const attempt = {
  attempt_id: "offline-attempt",
  provider: "stripe_test",
  simulated: false,
  publishable_key: "pk_test_offline",
  client_secret: "pi_offline_secret_fixture",
  status: "requires_payment_method",
  amount: 16500,
  currency: "eur",
} as const;
afterEach(() => vi.unstubAllEnvs());
describe("Shared web and native checkout contract", () => {
  it("uses one server-priced booking attempt and never sends client money", async () => {
    const request = vi.fn().mockResolvedValue(attempt);
    expect(await startCheckout(request, "booking")).toEqual(attempt);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "/v1/bookings/booking/payment-intent",
      "POST",
      {},
    );
  });
  it("revalidates before invoking the card SDK and preserves cancel semantics", async () => {
    const request = vi.fn().mockResolvedValue(attempt),
      present = vi.fn().mockResolvedValue("canceled");
    expect(await submitCheckout(request, "booking", attempt, present)).toBe(
      "canceled",
    );
    expect(present).toHaveBeenCalledExactlyOnceWith(attempt);
    expect(request.mock.invocationCallOrder[0]).toBeLessThan(
      present.mock.invocationCallOrder[0],
    );
  });
  it("does not open or reconfirm an already processing or successful provider intent", async () => {
    for (const status of ["processing", "succeeded"]) {
      const present = vi.fn();
      expect(
        await submitCheckout(
          vi
            .fn()
            .mockResolvedValue({ ...attempt, status, client_secret: null }),
          "booking",
          attempt,
          present,
        ),
      ).toBe("submitted");
      expect(present).not.toHaveBeenCalled();
    }
  });
  it("blocks the SDK if payer access or reservation validity changes", async () => {
    const present = vi.fn();
    for (const message of [
      "Reservation expired",
      "Assigned payer changed",
      "Account suspended",
      "Network unavailable",
    ]) {
      await expect(
        submitCheckout(
          vi.fn().mockRejectedValue(new Error(message)),
          "booking",
          attempt,
          present,
        ),
      ).rejects.toThrow(message);
    }
    expect(present).not.toHaveBeenCalled();
  });
  it("refuses remapped attempts, changed prices, keys and secrets", async () => {
    const present = vi.fn();
    for (const patch of [
      { attempt_id: "different" },
      { amount: 17500 },
      { publishable_key: "pk_test_changed" },
      { client_secret: "pi_other_secret_fixture" },
    ]) {
      await expect(
        submitCheckout(
          vi.fn().mockResolvedValue({ ...attempt, ...patch }),
          "booking",
          attempt,
          present,
        ),
      ).rejects.toThrow("Checkout changed");
    }
    expect(present).not.toHaveBeenCalled();
  });
  it("fails closed on live keys, server keys, malformed amounts, secrets, statuses and modes", () => {
    for (const patch of [
      { publishable_key: "pk_live_abc" },
      { publishable_key: "sk_test_abc" },
      { amount: -1 },
      { amount: 10.5 },
      { currency: "usd" },
      { status: "canceled" },
      { status: "requires_capture" },
      { client_secret: null },
      { client_secret: "invalid" },
      { simulated: true },
      { provider: "live" },
    ])
      expect(() => validateCheckoutAttempt({ ...attempt, ...patch })).toThrow(
        "invalid response",
      );
  });
  it("does not translate SDK success into paid status or swallow ambiguous SDK errors", async () => {
    await expect(
      submitCheckout(
        vi.fn().mockResolvedValue(attempt),
        "booking",
        attempt,
        vi.fn().mockRejectedValue(new Error("Network interrupted")),
      ),
    ).rejects.toThrow("Network interrupted");
    expect(
      paymentOutcome({
        status: "awaiting_payment",
        payment_status: "processing",
      }),
    ).toBe("pending");
    expect(
      paymentOutcome({ status: "confirmed", payment_status: "paid" }),
    ).toBe("confirmed");
    expect(
      paymentOutcome({ status: "expired", payment_status: "review_required" }),
    ).toBe("review");
    expect(
      paymentOutcome({ status: "expired", payment_status: "pending" }),
    ).toBe("closed");
  });
});
describe("Local provider configuration boundary", () => {
  it("keeps local simulation independent of third-party SDK credentials", () => {
    vi.stubEnv("PAYMENT_PROVIDER", "local_simulator");
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    expect(checkoutConfiguration("local_simulator")).toEqual({
      mode: "local_simulator",
      available: true,
    });
    expect(checkoutConfiguration("stripe_test").available).toBe(false);
  });
  it("requires matching test configuration and exposes only the publishable key", () => {
    vi.stubEnv("PAYMENT_PROVIDER", "stripe_test");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_offline");
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_offline");
    vi.stubEnv("STRIPE_ACCOUNT_ID", "acct_checkout_offline");
    expect(checkoutConfiguration("stripe_test")).toEqual({
      mode: "stripe_test",
      available: true,
      publishable_key: "pk_test_offline",
    });
    expect(checkoutConfiguration("local_simulator").available).toBe(false);
    vi.stubEnv("STRIPE_ACCOUNT_ID", "");
    expect(checkoutConfiguration("stripe_test").available).toBe(false);
    vi.stubEnv("STRIPE_ACCOUNT_ID", "acct_checkout_offline");
    for (const key of ["", "pk_live_offline", "sk_test_offline"]) {
      vi.stubEnv("STRIPE_PUBLISHABLE_KEY", key);
      expect(checkoutConfiguration("stripe_test").available).toBe(false);
    }
    vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_offline");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_live_offline");
    expect(checkoutConfiguration("stripe_test").available).toBe(false);
  });
});
