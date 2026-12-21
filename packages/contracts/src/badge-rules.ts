export const badgeMetrics = {
  completed_bookings: { label: "Completed bookings", max: 100000, step: 1 },
  review_count: { label: "Published reviews", max: 100000, step: 1 },
  average_rating: { label: "Average published rating", max: 5, step: 0.1 },
  account_days: { label: "Account age in days", max: 36500, step: 1 },
} as const;
export type BadgeMetric = keyof typeof badgeMetrics;
export type BadgeRule = { metric: BadgeMetric; minimum: number };
