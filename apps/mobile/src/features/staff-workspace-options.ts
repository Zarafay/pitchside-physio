export type WorkspaceAccess = {
  is_admin?: boolean;
  admin_mfa_required?: boolean;
  staff_permissions?: readonly string[];
};
type WorkspaceItem = {
  title: string;
  description: string;
  route: string;
  permission?: string;
  icon: "profile" | "calendar" | "message" | "bell";
};
const sections: { title: string; items: WorkspaceItem[] }[] = [
  {
    title: "Daily work",
    items: [
      {
        title: "Finance",
        description: "Payments, refunds and financial reviews",
        route: "/finance",
        permission: "finance",
        icon: "calendar",
      },
      {
        title: "Credential verification",
        description: "Review practitioner documents",
        route: "/verification",
        permission: "verification",
        icon: "profile",
      },
      {
        title: "Support cases",
        description: "Help people and follow up on cases",
        route: "/support-cases",
        permission: "support",
        icon: "message",
      },
    ],
  },
  {
    title: "Safety & access",
    items: [
      {
        title: "Moderation flags",
        description: "Assigned reviews, deadlines and decisions",
        route: "/admin/flags",
        icon: "profile",
      },
      {
        title: "Operational incidents",
        description: "Service issues and account activity reports",
        route: "/admin/incidents",
        icon: "bell",
      },
      {
        title: "Message reports",
        description: "Review reported conversations",
        route: "/admin/message-reports",
        icon: "message",
      },
      {
        title: "Staff invitations",
        description: "Invite department members and review responses",
        route: "/admin/staff-invitations",
        icon: "profile",
      },
      {
        title: "Content changes",
        description: "Review website, policy and article updates",
        route: "/admin/content-changes",
        icon: "bell",
      },
      {
        title: "Staff access",
        description: "Manage department permissions",
        route: "/admin/staff",
        icon: "profile",
      },
    ],
  },
  {
    title: "Enquiries",
    items: [
      {
        title: "Contact enquiries",
        description: "Review messages from prospective members",
        route: "/admin/contacts",
        icon: "message",
      },
      {
        title: "Email capacity",
        description: "Shared allowance and quota observer health",
        route: "/admin/email-capacity",
        icon: "bell",
      },
      {
        title: "Auth emails",
        description: "Verification, sign-in and recovery delivery",
        route: "/admin/auth-email",
        icon: "bell",
      },
      {
        title: "Guest enquiry emails",
        description: "Review delivery issues and recovery",
        route: "/admin/guest-email",
        icon: "bell",
      },
    ],
  },
  {
    title: "Payout operations",
    items: [
      {
        title: "Payout accounts",
        description: "Account setup and provider reviews",
        route: "/admin/connect-accounts",
        icon: "profile",
      },
      {
        title: "Bank payouts",
        description: "Follow bank payout status",
        route: "/admin/bank-payouts",
        icon: "calendar",
      },
      {
        title: "Practitioner transfers",
        description: "Review transfers and reversals",
        route: "/admin/transfers",
        icon: "calendar",
      },
    ],
  },
];
// Navigation visibility only. Each destination and API still enforces current
// account authority and MFA; this catalogue does not grant access.
export function staffWorkspaceSections(
  access: WorkspaceAccess | null | undefined,
) {
  if (access?.admin_mfa_required) return [];
  return sections
    .map((section) => ({
      title: section.title,
      items: section.items.filter(
        (item) =>
          access?.is_admin === true ||
          (!!item.permission &&
            access?.staff_permissions?.includes(item.permission)),
      ),
    }))
    .filter((section) => section.items.length > 0);
}
export function hasStaffWorkspace(access: WorkspaceAccess | null | undefined) {
  return (
    access?.admin_mfa_required === true ||
    staffWorkspaceSections(access).length > 0
  );
}
