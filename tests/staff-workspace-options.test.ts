import { expect, it } from "vitest";
import {
  staffWorkspaceSections,
  hasStaffWorkspace,
} from "../apps/mobile/src/features/staff-workspace-options.ts";
import { isMobileDestination } from "../packages/contracts/src/navigation.ts";
const destinations = (access: Parameters<typeof staffWorkspaceSections>[0]) =>
  staffWorkspaceSections(access).flatMap((section) =>
    section.items.map((item) => item.route),
  );
it.each([
  null,
  undefined,
  {},
  { is_admin: false },
  { staff_permissions: [] },
  { staff_permissions: ["unknown"] },
])(
  "does not show staff tools to an account without supported staff access: %j",
  (access) => {
    expect(hasStaffWorkspace(access)).toBe(false);
    expect(destinations(access)).toEqual([]);
  },
);
it.each([
  ["finance", "/finance"],
  ["verification", "/verification"],
  ["support", "/support-cases"],
])("limits %s staff navigation to its own department", (permission, path) => {
  expect(destinations({ staff_permissions: [permission] })).toEqual([path]);
});
it("combines departments without administrator-only tools or duplicate links", () => {
  expect(
    destinations({
      staff_permissions: ["finance", "support", "verification", "finance"],
    }),
  ).toEqual(["/finance", "/verification", "/support-cases"]);
});
it("gives administrators all supported workspaces and none outside the mobile route allowlist", () => {
  const paths = destinations({ is_admin: true });
  expect(paths).toHaveLength(16);
  expect(paths).toContain("/admin/content-changes");
  expect(paths).toContain("/admin/staff-invitations");
  expect(paths).toContain("/admin/email-capacity");
  expect(new Set(paths).size).toBe(paths.length);
  expect(paths).toContain("/admin/incidents");
  expect(paths).toContain("/admin/flags");
  expect(paths.every(isMobileDestination)).toBe(true);
});
it("removes revoked department navigation on the next access projection", () => {
  const access = { staff_permissions: ["finance"] };
  expect(hasStaffWorkspace(access)).toBe(true);
  access.staff_permissions = [];
  expect(hasStaffWorkspace(access)).toBe(false);
});

it.each([
  { is_admin: false, staff_permissions: [], admin_mfa_required: true },
  { is_admin: true, staff_permissions: ["finance"], admin_mfa_required: true },
])(
  "keeps the MFA entry discoverable without exposing staff destinations before verification",
  (access) => {
    expect(hasStaffWorkspace(access)).toBe(true);
    expect(destinations(access)).toEqual([]);
  },
);
