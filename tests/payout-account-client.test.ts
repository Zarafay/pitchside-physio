import { expect, it } from "vitest";
import {
  payoutAccountCopy,
  validatePayoutLink,
} from "../packages/contracts/src/use-payout-account.ts";
import { mobileNotificationRoute } from "../packages/contracts/src/notification-route.ts";
it("does not present stale or unverified setup as payout readiness", () => {
  expect(
    payoutAccountCopy({ account: { state: "ready", current: false } }).title,
  ).not.toContain("Ready");
  expect(
    payoutAccountCopy({ account: { state: "ready", current: true } }).title,
  ).toContain("Ready");
  expect(
    payoutAccountCopy({
      account: {
        state: "ready",
        current: true,
        create_error: "review_required",
      },
    }).title,
  ).toContain("review");
  expect(mobileNotificationRoute("/payout-settings")).toBe("/payout-settings");
});
it("rejects forged, embedded-credential, non-HTTPS and expired hosted account links", () => {
  const expiry = Math.floor(Date.now() / 1000) + 120;
  expect(
    validatePayoutLink({
      url: "https://connect.stripe.com/setup/test",
      expires_at: expiry,
    }),
  ).toBe("https://connect.stripe.com/setup/test");
  for (const url of [
    "https://connect.stripe.com.evil.test/setup",
    "javascript:alert(1)",
    "http://connect.stripe.com/setup",
    "https://user:secret@connect.stripe.com/setup",
    "https://connect.stripe.com:444/setup",
    "https://other.test/?next=https://connect.stripe.com",
  ])
    expect(() => validatePayoutLink({ url, expires_at: expiry })).toThrow();
  expect(() =>
    validatePayoutLink({
      url: "https://connect.stripe.com/setup/test",
      expires_at: 1,
    }),
  ).toThrow();
});
