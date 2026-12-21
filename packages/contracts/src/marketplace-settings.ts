export const marketplaceSettingFields = {
  fixturePlatformFeeMinor: {
    label: "Fixture platform fee (€)",
    min: 0,
    max: 50000,
    step: 1,
    scale: 100,
    description:
      "Added to new fixture reservations; existing bookings keep their recorded fee.",
  },
  advertPriceMinor: {
    label: "Advert price (€)",
    min: 100,
    max: 100000,
    step: 1,
    scale: 100,
    description: "Used for a new advert payment or renewal order.",
  },
  advertDurationDays: {
    label: "Advert period (days)",
    min: 1,
    max: 365,
    step: 1,
    scale: 1,
    description:
      "New paid periods only; existing advert expiry dates stay unchanged.",
  },
  reservationMinutes: {
    label: "Checkout reservation (minutes)",
    min: 5,
    max: 60,
    step: 1,
    scale: 1,
    description: "Time allowed to pay a newly selected fixture quote.",
  },
} as const;
export type MarketplaceValues = {
  [K in keyof typeof marketplaceSettingFields]: number;
};
export type MarketplacePolicy = MarketplaceValues & {
  version: string;
  revision: number;
  effective_at: string;
  currency: "EUR";
  approvedForLaunch: false;
};
