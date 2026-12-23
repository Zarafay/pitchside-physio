import { DateTime } from "luxon";
import { irelandToUTC } from "./time.ts";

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

export const arrivalOptions = [
  ["30", "30 minutes"],
  ["45", "45 minutes"],
  ["60", "1 hour"],
  ["90", "1 hour 30 minutes"],
  ["custom", "Custom"],
] as const;
export const responsibilities = [
  "Pitchside first aid",
  "Pre-match strapping",
  "Taping",
  "Post-match assessment",
  "Warm-up support",
];

export const defaultCoverTimes = {
  date: "",
  start: "",
  end: "",
  lead: "30",
  customMinutes: "",
};
export function estimatedCoverEnd(start: string) {
  return new Date(Date.parse(start) + 3 * 3600000).toISOString();
}

type Schedule = {
  starts_at: string;
  arrival_at: string;
  ends_at: string | null;
};
export function coverSchedule(form: typeof defaultCoverTimes): Schedule {
  if (!/^\d{4}-\d\d-\d\d$/.test(form.date) || !/^\d\d:\d\d$/.test(form.start))
    throw new Error("Enter the date and start time.");
  const lead = form.lead === "custom" ? form.customMinutes : form.lead;
  if (!/^\d+$/.test(lead) || +lead < 1 || +lead > 1440)
    throw new Error(
      "Enter between 1 and 1,440 whole minutes before the start.",
    );
  const starts_at = irelandToUTC(`${form.date}T${form.start}`);
  // Subtract elapsed minutes from the instant, including across Irish clock changes.
  const arrival_at = new Date(
    Date.parse(starts_at) - Number(lead) * 60000,
  ).toISOString();
  if (form.end && !/^\d\d:\d\d$/.test(form.end))
    throw new Error("Enter the end time as HH:mm or leave it blank.");
  const ends_at = form.end ? irelandToUTC(`${form.date}T${form.end}`) : null;
  if (ends_at && Date.parse(ends_at) <= Date.parse(starts_at))
    throw new Error("Choose an end time after the start or leave it blank.");
  return { starts_at, arrival_at, ends_at };
}

export function coverPreview(
  form: typeof defaultCoverTimes,
  replacement?: Schedule & { end_estimated?: boolean },
) {
  if (!replacement && (!form.date || !form.start))
    return {
      arrival: "",
      end: "",
      estimated: false,
      error: "Enter the date and start time.",
    };
  try {
    const schedule = replacement ?? coverSchedule(form);
    const local = (iso: string) =>
      DateTime.fromISO(iso, { zone: "Europe/Dublin" }).setLocale("en-IE");
    const start = local(schedule.starts_at);
    const display = (iso: string) => {
      const value = local(iso);
      return value.toFormat(
        start.hasSame(value, "day") ? "HH:mm" : "HH:mm (ccc d LLL)",
      );
    };
    return {
      arrival: display(schedule.arrival_at),
      end: display(schedule.ends_at ?? estimatedCoverEnd(schedule.starts_at)),
      estimated: !schedule.ends_at || !!replacement?.end_estimated,
      error: "",
    };
  } catch (e) {
    return {
      arrival: "",
      end: "",
      estimated: false,
      error: (e as Error).message,
    };
  }
}
