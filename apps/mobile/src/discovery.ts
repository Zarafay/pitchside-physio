export const coverKinds = ["fixture", "seasonal", "yearly"] as const;
export function selectedCover(value: unknown) {
  return coverKinds.find((kind) => kind === value);
}
export function coverDestination(
  kind: (typeof coverKinds)[number],
  signedIn: boolean,
) {
  const next = "/requests?cover=" + kind;
  return signedIn ? next : "/profile/register?next=" + encodeURIComponent(next);
}
export const infoTitles = {
  "/about": "About Pitchside",
  "/how-it-works": "How it works",
  "/faq": "Frequently asked questions",
} as const;
export const isInfoPage = (path: string): path is keyof typeof infoTitles =>
  Object.prototype.hasOwnProperty.call(infoTitles, path);
export const counties = [
  "Carlow",
  "Cavan",
  "Clare",
  "Cork",
  "Donegal",
  "Dublin",
  "Galway",
  "Kerry",
  "Kildare",
  "Kilkenny",
  "Laois",
  "Leitrim",
  "Limerick",
  "Longford",
  "Louth",
  "Mayo",
  "Meath",
  "Monaghan",
  "Offaly",
  "Roscommon",
  "Sligo",
  "Tipperary",
  "Waterford",
  "Westmeath",
  "Wexford",
  "Wicklow",
];
export const sports = [
  "Rugby",
  "Soccer",
  "Gaelic football",
  "Hurling",
  "Camogie",
  "Hockey",
  "Athletics",
  "Other",
];
