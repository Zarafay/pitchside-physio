import { afterEach, expect, it, vi } from "vitest";
import {
  arrivalOptions,
  counties,
  coverPreview,
  coverSchedule,
  defaultCoverTimes,
} from "@pitchside/contracts/cover";
import { searchVenues } from "../apps/api/src/venue-search.ts";

const fixture = { ...defaultCoverTimes, date: "2027-07-12", start: "14:00" };

it("lists counties alphabetically, with four arrival choices and custom minutes", () => {
  expect(counties).toEqual([...new Set(counties)].sort());
  expect(counties).toHaveLength(26);
  expect(
    arrivalOptions.map(
      ([lead]) =>
        coverPreview({ ...fixture, lead, customMinutes: "75" }).arrival,
    ),
  ).toEqual(["13:30", "13:15", "13:00", "12:30", "12:45"]);
  expect(coverSchedule(fixture)).toEqual({
    starts_at: "2027-07-12T13:00:00.000Z",
    arrival_at: "2027-07-12T12:30:00.000Z",
    ends_at: null,
  });
  expect(coverPreview({ ...fixture, start: "17:30" })).toMatchObject({
    arrival: "17:00",
    end: "20:30",
    estimated: true,
  });
  expect(coverPreview({ ...fixture, end: "16:45" })).toMatchObject({
    end: "16:45",
    estimated: false,
  });
});

it("uses elapsed minutes across midnight and the Irish spring clock change", () => {
  expect(coverPreview({ ...fixture, start: "00:15" }).arrival).toContain(
    "23:45 (Sun 11 Jul)",
  );
  expect(coverPreview({ ...fixture, start: "23:45" }).end).toContain(
    "02:45 (Tue 13 Jul)",
  );
  const spring = { ...fixture, date: "2027-03-28", start: "02:15" };
  expect(coverPreview(spring).arrival).toBe("00:45");
  expect(() => coverSchedule({ ...spring, start: "01:30" })).toThrow(
    /does not exist/,
  );
  expect(() =>
    coverSchedule({ ...fixture, date: "2027-10-31", start: "01:30" }),
  ).toThrow(/twice/);
});

it("rejects invalid lead times and ends but keeps inherited schedules intact", () => {
  for (const customMinutes of ["", "0", "-1", "1.5", "1441"]) {
    expect(() =>
      coverSchedule({ ...fixture, lead: "custom", customMinutes }),
    ).toThrow(/whole minutes/);
  }
  expect(() => coverSchedule({ ...fixture, end: "13:30" })).toThrow(
    /after the start/,
  );
  expect(
    coverPreview(defaultCoverTimes, {
      starts_at: "2027-07-12T13:00:00Z",
      arrival_at: "2027-07-12T12:23:00Z",
      ends_at: "2027-07-12T15:00:00Z",
    }),
  ).toMatchObject({ arrival: "13:23", end: "16:00", estimated: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
function feature(name: string, extra = {}, coordinates = [-6.28, 53.34]) {
  return {
    properties: { name, countrycode: "IE", ...extra },
    geometry: { type: "Point", coordinates },
  };
}
function geocoder(...features: unknown[]) {
  const mock = vi.fn(async (_url: URL) => Response.json({ features }));
  vi.stubGlobal("fetch", mock);
  return mock;
}
it("normalises Eircodes and declines fuzzy postcodes, invalid points and overseas matches", async () => {
  const mock = geocoder(
    feature("D02 X286"),
    feature("D02 X285", {}, [53, -6]),
    feature("D02 X285", { countrycode: "GB" }),
    feature("D02 X285"),
  );
  expect(await searchVenues("d02x285", "Dublin")).toEqual([
    { label: "D02 X285", latitude: 53.34, longitude: -6.28 },
  ]);
  expect(mock.mock.calls[0][0].searchParams.get("q")).toBe("D02 X285");
  expect(await searchVenues("D02 X287", "Dublin")).toEqual([]);
  expect(await searchVenues("D6W XY12", "Dublin")).toEqual([]);
  expect(mock.mock.calls[2][0].searchParams.get("q")).toBe("D6W XY12");
});
it("searches addresses with county context and only offers specific, distinct matches", async () => {
  const stadium = feature("Local stadium", {
    city: "Cork",
    street: "Park Road",
  });
  const mock = geocoder(feature("Cork", { type: "city" }), stadium, stadium);
  expect(await searchVenues("Park Road", "Cork")).toEqual([
    {
      label: "Local stadium, Park Road, Cork",
      latitude: 53.34,
      longitude: -6.28,
    },
  ]);
  expect(mock.mock.calls[0][0].searchParams.get("q")).toBe("Park Road, Cork");
});
