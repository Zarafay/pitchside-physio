export const clubViews = {
  members: "Members",
  jobs: "Requests",
  bookings: "Bookings",
  invitations: "Invitations",
} as const;
export type ClubView = keyof typeof clubViews;
export const clubStates: Record<ClubView, readonly string[]> = {
  members: ["all", "active", "unavailable"],
  jobs: [
    "all",
    "active",
    "draft",
    "awaiting_payment",
    "open",
    "reserved",
    "filled",
    "closed",
    "expired",
    "removed",
  ],
  bookings: [
    "all",
    "awaiting_payment",
    "confirmed",
    "awaiting_completion",
    "completed",
    "disputed",
    "cancelled",
  ],
  invitations: ["all", "pending", "accepted", "declined", "revoked", "expired"],
};
export const clubRoles = ["all", "owner", "manager", "finance"] as const;
