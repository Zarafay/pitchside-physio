export const policyPageSlugs = [
  "platform",
  "terms",
  "privacy",
  "cancellation",
] as const;
export type PolicySlug = (typeof policyPageSlugs)[number];
export type PolicyDocument = {
  title: string;
  introduction: string;
  sections: { heading: string; body: string }[];
};
export const policyNotice =
  "Local development policy notes — not final launch terms. Final terms, privacy notices, controller details, retention schedules and commercial rules need owner and professional review.";
const platform = {
  heading: "How the platform works",
  body: "Single fixtures use anonymous quotes. Only the selected practitioner’s identity is revealed to the authorised booking party after payment confirmation. Seasonal and yearly roles use named applications with applicant consent; parties agree employment, fees and wages directly.",
};
const commercial = {
  heading: "Provisional commercial policies",
  body: "Prices are configurable planning assumptions awaiting final business decisions. Cancellation and disputes are manually reviewed. There is no live payment processing in this local version.",
};
const privacy = {
  heading: "Privacy & safety",
  body: "Professional documents are private to the practitioner and admin verification team. Booking data and conversations require authorised access. Do not upload clinical records. Uploaded local documents are not yet connected to a production malware-scanning service.",
};
const notifications = {
  heading: "Notifications",
  body: "Relevant persisted actions produce inbox notifications and email intents. Message emails are sent even when a conversation is read online, unless message email preferences are disabled. Essential updates remain on. This local preview captures test email locally; selected test recipients and events can also use the configured SMTP connection.",
};
export const policyDefaults: Record<PolicySlug, PolicyDocument> = {
  platform: {
    title: "Platform policies",
    introduction:
      "How bookings, privacy and updates work in this local preview.",
    sections: [platform, commercial, privacy, notifications],
  },
  terms: {
    title: "Terms of use",
    introduction:
      "Working notes for the platform terms. Final launch terms have not been supplied.",
    sections: [platform, commercial],
  },
  privacy: {
    title: "Privacy notice",
    introduction:
      "Working notes on platform privacy. Controller details and the final retention schedule remain to be supplied.",
    sections: [privacy, notifications],
  },
  cancellation: {
    title: "Cancellations & disputes",
    introduction:
      "Working notes for booking changes. Final cancellation and refund rules remain provisional.",
    sections: [
      {
        heading: "Booking changes",
        body: "Open the booking and use its rescheduling or cancellation options. A requested change is not automatically agreed. Any refund or replacement arrangements depend on the booking’s status and the applicable terms; support can review problems raised through the platform.",
      },
      commercial,
    ],
  },
};
export function isPolicySlug(value: string): value is PolicySlug {
  return (policyPageSlugs as readonly string[]).includes(value);
}
