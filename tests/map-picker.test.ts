import { it, expect } from "vitest";
import {
  mapPoint,
  mapMessage,
  mapFragment,
  venuePoint,
} from "../packages/contracts/src/travel.ts";
it("accepts finite paired points only and rejects untyped frame messages", () => {
  expect(mapPoint({ latitude: 0, longitude: 0 })).toEqual({
    latitude: 0,
    longitude: 0,
  });
  for (const value of [
    null,
    {},
    { latitude: null, longitude: null },
    { latitude: "53", longitude: -6 },
    { latitude: 91, longitude: 0 },
    { latitude: 0, longitude: Infinity },
  ])
    expect(mapPoint(value)).toBeNull();
  expect(mapMessage({ latitude: 53, longitude: -6 })).toBeNull();
  expect(
    mapMessage({
      type: "pitchside.map.point",
      latitude: 53,
      longitude: -6,
      extra: "ignored",
    }),
  ).toEqual({ latitude: 53, longitude: -6 });
  expect(
    venuePoint({ venue_latitude: null, venue_longitude: null }),
  ).toBeNull();
});
it("keeps private initial coordinates in the fragment, outside request paths and referrers", () => {
  const url = new URL(
    "http://127.0.0.1:4100/api/v1/maps/picker" +
      mapFragment({ latitude: 53.35, longitude: -6.26 }, 25),
  );
  expect(url.search).toBe("");
  expect(url.pathname).toBe("/api/v1/maps/picker");
  expect(new URLSearchParams(url.hash.slice(1)).get("lat")).toBe("53.35");
  const view = new URLSearchParams(
    mapFragment({ latitude: 0, longitude: 0 }, undefined, true).slice(1),
  );
  expect(view.get("mode")).toBe("view");
  expect(view.get("lat")).toBe("0");
  expect(new URLSearchParams(mapFragment(null).slice(1)).has("mode")).toBe(
    false,
  );
});
it("serves only fixed map assets with framing and network restrictions", async () => {
  const page = await fetch("http://127.0.0.1:4100/api/v1/maps/picker");
  expect(page.status).toBe(200);
  expect(page.headers.get("x-frame-options")).toBeNull();
  expect(page.headers.get("content-security-policy")).toContain(
    "connect-src 'none'",
  );
  expect(page.headers.get("content-security-policy")).toContain(
    "frame-ancestors",
  );
  expect(page.headers.get("referrer-policy")).toBe(
    "strict-origin-when-cross-origin",
  );
  expect(await page.text()).toContain("Use map centre");
  const lib = await fetch("http://127.0.0.1:4100/api/v1/maps/leaflet.js");
  expect(lib.status).toBe(200);
  expect(lib.headers.get("cache-control")).toContain("max-age");
  const blocked = await fetch("http://127.0.0.1:4100/api/v1/maps/package.json");
  expect(blocked.status).toBe(404);
});
