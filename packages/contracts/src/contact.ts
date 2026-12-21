export const contactTopics = [
  "booking",
  "account",
  "practitioner",
  "club",
  "other",
] as const;
export const contactTopicLabels: Record<
  (typeof contactTopics)[number],
  string
> = {
  booking: "Booking or cover",
  account: "My account",
  practitioner: "Working as a practitioner",
  club: "My club or team",
  other: "Something else",
};
export const contactConsentVersion = "contact-response-v1";
