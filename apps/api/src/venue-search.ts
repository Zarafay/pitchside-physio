import { z } from "zod";
import type { MapPoint } from "@pitchside/contracts/travel";

const feature = z.object({
  properties: z.object({
    countrycode: z.string(),
    name: z.string().optional(),
    postcode: z.string().optional(),
    street: z.string().optional(),
    housenumber: z.string().optional(),
    city: z.string().optional(),
    county: z.string().optional(),
    type: z.string().optional(),
  }),
  geometry: z.object({
    type: z.literal("Point"),
    coordinates: z.tuple([
      z.number().min(-10.8).max(-5.3),
      z.number().min(51.3).max(55.5),
    ]),
  }),
});
const compact = (s = "") => s.replace(/\s/g, "").toUpperCase();

export async function searchVenues(venue: string, county: string) {
  const code = venue.match(
    /\b(?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s*[0-9AC-FHKNPRTV-Y]{4}\b/i,
  );
  const eircode = code ? compact(code[0]) : "";
  const query = eircode
    ? eircode.slice(0, 3) + " " + eircode.slice(3)
    : venue.toLowerCase().includes(county.toLowerCase())
      ? venue
      : venue + ", " + county;
  const url = new URL("https://photon.komoot.io/api/");
  url.search = new URLSearchParams({
    q: query,
    bbox: "-10.8,51.3,-5.3,55.5",
    limit: "6",
    lang: "en",
  }).toString();
  const response = await fetch(url, {
    headers: { "User-Agent": "PitchsidePhysio/1.0 (venue search)" },
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error("Venue search unavailable");
  const data = z
    .object({ features: z.array(z.unknown()) })
    .parse(await response.json());
  const matches: (MapPoint & { label: string })[] = [];
  for (const item of data.features) {
    const result = feature.safeParse(item);
    if (!result.success) continue;
    const { properties: p, geometry } = result.data;
    if (p.countrycode.toUpperCase() !== "IE") continue;
    // Photon also suggests similar postcodes. Never pin a different property.
    if (
      eircode &&
      compact(p.name) !== eircode &&
      compact(p.postcode) !== eircode
    )
      continue;
    if (["country", "state", "county", "city"].includes(p.type ?? "")) continue;
    const street = [p.housenumber, p.street].filter(Boolean).join(" ");
    const label = [
      ...new Set(
        [p.name, street, p.city, p.county, p.postcode].filter(Boolean),
      ),
    ].join(", ");
    if (!label || matches.some((match) => match.label === label)) continue;
    const [longitude, latitude] = geometry.coordinates;
    matches.push({ label, latitude, longitude });
    if (matches.length === 4) break;
  }
  return matches;
}
