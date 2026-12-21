export type MapPoint = { latitude: number; longitude: number };
export function mapPoint(value: unknown): MapPoint | null {
  if (!value || typeof value !== "object") return null;
  const p = value as MapPoint;
  return typeof p.latitude === "number" &&
    Number.isFinite(p.latitude) &&
    Math.abs(p.latitude) <= 90 &&
    typeof p.longitude === "number" &&
    Number.isFinite(p.longitude) &&
    Math.abs(p.longitude) <= 180
    ? { latitude: p.latitude, longitude: p.longitude }
    : null;
}
export function mapMessage(value: unknown): MapPoint | null {
  return value &&
    typeof value === "object" &&
    (value as any).type === "pitchside.map.point"
    ? mapPoint(value)
    : null;
}
export function mapFragment(
  point: MapPoint | null,
  radius?: number,
  readOnly = false,
) {
  const p = new URLSearchParams();
  if (point) {
    p.set("lat", String(point.latitude));
    p.set("lon", String(point.longitude));
  }
  if (radius) p.set("radius", String(radius));
  if (readOnly) p.set("mode", "view");
  return "#" + p;
}
export function venuePoint(job: any) {
  return mapPoint({
    latitude: job.venue_latitude,
    longitude: job.venue_longitude,
  });
}
export const travelExplanation =
  "Your base is private. Radius alerts replace your county choices and use approximate straight-line distance, not driving distance. Fixtures without a venue pin will not match. You can still browse and quote for other jobs.";
