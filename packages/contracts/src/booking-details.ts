export const bookingDetailFields = [
  { key: "title", label: "Fixture title", max: 160, min: 6 },
  { key: "sport", label: "Sport", max: 80, min: 2 },
  { key: "county", label: "County", max: 60, min: 2 },
  { key: "venue", label: "Venue", max: 180, min: 3 },
  { key: "profession", label: "Required profession", max: 80, min: 2 },
  {
    key: "description",
    label: "Cover instructions (optional)",
    max: 5000,
    min: 0,
  },
  { key: "duties", label: "Duties (one per line)", max: 1619, min: 0 },
  { key: "equipment", label: "Equipment", max: 120, min: 0 },
  { key: "contact_name", label: "On-site contact name", max: 100, min: 0 },
  { key: "contact_phone", label: "On-site contact phone", max: 40, min: 0 },
] as const;
export const bookingSports = [
  "Gaelic football",
  "Hurling",
  "Camogie",
  "Soccer",
  "Rugby",
  "Athletics",
  "Other",
];
export type BookingDetails = Record<
  (typeof bookingDetailFields)[number]["key"],
  string | string[]
>;
export const detailText = (value: string | string[]) =>
  Array.isArray(value) ? value.join("\n") : value;
export function changedBookingFields(
  original: BookingDetails,
  proposed: BookingDetails,
) {
  return bookingDetailFields.filter(
    ({ key }) =>
      JSON.stringify(original[key]) !== JSON.stringify(proposed[key]),
  );
}
