import { expect, it } from "vitest";
import {
  isMobileDestination,
  isInternalDestination,
  parentDestination,
} from "../packages/contracts/src/navigation.ts";
it.each([
  "/",
  "/discover",
  "/requests",
  "/bookings",
  "/messages",
  "/updates",
  "/profile",
  "/payout-settings",
  "/profile/recovery",
  "/profile/settings",
  "/profile/workspace",
  "/profile/availability",
  "/profile/register",
  "/profile/verify",
  "/organisation",
  "/payment-requests",
  "/applications",
  "/support",
  "/support-cases",
  "/admin/contacts",
  "/admin/connect-accounts",
  "/admin/transfers",
  "/admin/bank-payouts",
  "/message-reports",
  "/admin/message-reports",
  "/jobs/fixture-id",
  "/bookings/booking-id",
  "/messages/thread-id",
  "/finance?tab=advert_recovery&q=scan-id",
  "/finance?tab=advert_refund_recovery&q=refund-scan-id",
  "/finance?tab=advert_events&q=event-id",
  "/verification?account=profile-id&filter=pending",
])("recognises reachable mobile destination %s", (path) =>
  expect(isMobileDestination(path)).toBe(true),
);
it.each([
  "/missing",
  "/profile/missing",
  "/bookings/id/extra",
  "/admin/secret",
  "https://other.example",
  "//other.example",
  "/jobs",
  "/messages/",
  "/finance/extra?tab=advert_recovery",
  "/\\other.example",
  "/%2fother.example",
  "/finance\n",
])("rejects unsupported destination %s instead of showing discovery", (path) =>
  expect(isMobileDestination(path)).toBe(false),
);
it.each([
  "//other.example",
  "/\\other.example",
  "/%5cother.example",
  "/%2fother.example",
  "/%00",
  "/%invalid",
  "https://other.example",
  "/\n/other.example",
])("rejects unsafe login return destination %s", (path) =>
  expect(isInternalDestination(path)).toBe(false),
);
it("preserves internal finance filters through a login return URL", () => {
  const target = "/finance?tab=advert_recovery&q=scan-id";
  const login = "/login?" + new URLSearchParams({ next: target });
  const restored = new URL(login, "https://pitchside.invalid").searchParams.get(
    "next",
  )!;
  expect(restored).toBe(target);
  expect(isInternalDestination(restored)).toBe(true);
  expect(isMobileDestination(restored)).toBe(true);
});
it.each([
  ["/jobs/id", "mobile", "/discover"],
  ["/jobs/id", "web", "/jobs"],
  ["/bookings/id", "mobile", "/bookings"],
  ["/profile/settings", "mobile", "/profile"],
  ["/payout-settings", "mobile", "/profile"],
  ["/payout-settings", "web", "/earnings"],
  ["/admin/message-reports", "mobile", "/profile/workspace"],
  ["/admin/incidents", "mobile", "/profile/workspace"],
  ["/profile/workspace", "mobile", "/profile"],
  ["/post-job", "web", "/my-jobs"],
  ["/edit-job/id", "web", "/my-jobs"],
  ["/missing", "mobile", "/"],
  ["/profile", "web", "/"],
] as const)("provides safe parent from %s on %s", (path, surface, parent) =>
  expect(parentDestination(path, surface)).toBe(parent),
);
