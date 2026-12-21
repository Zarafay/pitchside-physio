export const adminHistoryDefinitions = {
  jobs: {
    label: "Requests",
    filters: [
      ["all", "All requests"],
      ["active", "Open or reserved"],
      ["closed", "Closed or expired"],
      ["removed", "Removed by admin"],
    ],
  },
  bookings: {
    label: "Bookings",
    filters: [
      ["all", "All participation"],
      ["requester", "As requester"],
      ["practitioner", "As practitioner"],
      ["payer", "As payer"],
    ],
  },
  credentials: {
    label: "Verification evidence",
    filters: [
      ["all", "All evidence"],
      ["pending", "Pending"],
      ["approved", "Approved"],
      ["rejected", "Rejected"],
      ["expired", "Expired"],
    ],
  },
} as const;
export type AdminHistorySection = keyof typeof adminHistoryDefinitions;
export const adminHistorySections = Object.keys(
  adminHistoryDefinitions,
) as AdminHistorySection[];
