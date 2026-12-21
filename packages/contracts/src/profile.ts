export const profileSports = [
  "Gaelic football",
  "Hurling",
  "Camogie",
  "Soccer",
  "Rugby",
  "Athletics",
  "Other",
];
export const profileCounties = [
  "Dublin",
  "Cork",
  "Galway",
  "Kildare",
  "Wicklow",
  "Meath",
  "Limerick",
  "Waterford",
  "Kerry",
  "Mayo",
  "Clare",
  "Donegal",
  "Wexford",
  "Westmeath",
  "Offaly",
  "Laois",
  "Kilkenny",
  "Tipperary",
  "Carlow",
  "Louth",
  "Monaghan",
  "Cavan",
  "Longford",
  "Leitrim",
  "Roscommon",
  "Sligo",
];
export type ProfileDraft = {
  full_name: string;
  county: string;
  bio: string;
  experience_years: string;
  sports: string[];
  preferred_counties: string[];
  minimum_fee: string;
};
export function profileDraft(me: any): ProfileDraft {
  return {
    full_name: me.full_name,
    county: me.county,
    bio: me.bio,
    experience_years: String(me.experience_years),
    sports: [...me.sports],
    preferred_counties: [...me.preferred_counties],
    minimum_fee: me.minimum_fee ? (me.minimum_fee / 100).toFixed(2) : "",
  };
}
export function profilePayload(d: ProfileDraft, id: string, revision: number) {
  if (d.full_name.trim().length < 2) throw Error("Enter your full name.");
  if (d.county.trim().length < 2) throw Error("Choose your home county.");
  if (!/^\d+$/.test(d.experience_years) || Number(d.experience_years) > 70)
    throw Error("Experience must be a whole number from 0 to 70.");
  if (
    d.minimum_fee &&
    (!/^\d+(\.\d{1,2})?$/.test(d.minimum_fee) || Number(d.minimum_fee) > 100000)
  )
    throw Error(
      "Use a fee between €0 and €100,000, with at most two decimal places.",
    );
  return {
    ...d,
    expected_user_id: id,
    expected_revision: revision,
    experience_years: Number(d.experience_years),
    minimum_fee: Math.round(Number(d.minimum_fee || 0) * 100),
  };
}
export const minimumFeeHint = (cents: number) =>
  cents > 0
    ? `Your private preferred minimum is €${(cents / 100).toFixed(2)}. You can choose a different fee for this fixture.`
    : "";
