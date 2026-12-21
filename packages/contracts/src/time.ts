import { DateTime } from "luxon";
export function irelandToUTC(local: string): string {
  const value = DateTime.fromISO(local, { zone: "Europe/Dublin" });
  if (
    !value.isValid ||
    value.toFormat("yyyy-MM-dd'T'HH:mm") !== local.slice(0, 16)
  )
    throw new Error(
      "This local time does not exist in Ireland. Choose another time.",
    );
  if (value.getPossibleOffsets().length > 1)
    throw new Error(
      "This time occurs twice when Irish clocks change. Choose an unambiguous time.",
    );
  return value.toUTC().toISO()!;
}
