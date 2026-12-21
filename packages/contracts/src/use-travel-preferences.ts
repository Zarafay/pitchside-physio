import { useEffect, useRef, useState } from "react";
import { mapPoint, type MapPoint } from "./travel.ts";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
// Mount with key=userId so an account switch cannot retain a private draft.
export function useTravelPreferences(userId: string, request: Request) {
  const [point, setPoint] = useState<MapPoint | null>(null),
    [enabled, setEnabled] = useState(false),
    [radius, setRadius] = useState("25"),
    [revision, setRevision] = useState<number | null>(null),
    [busy, setBusy] = useState(true),
    [error, setError] = useState(""),
    [success, setSuccess] = useState("");
  const live = useRef(true),
    pending = useRef(false),
    requestRef = useRef(request);
  requestRef.current = request;
  function accept(v: any) {
    if (v.user_id !== userId)
      throw Error("Your account changed. Reopen travel preferences.");
    setPoint(mapPoint(v));
    setEnabled(v.radius_km !== null);
    setRadius(String(v.radius_km ?? 25));
    setRevision(v.revision);
  }
  useEffect(() => {
    live.current = true;
    let active = true;
    requestRef
      .current("/v1/me/travel-preferences")
      .then((v) => {
        if (active) accept(v);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
      live.current = false;
    };
  }, [userId]);
  async function run(save: boolean) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      if (save && revision === null)
        throw Error("Load your current preferences first.");
      if (
        save &&
        enabled &&
        (!point ||
          !/^\d+$/.test(radius) ||
          Number(radius) < 1 ||
          Number(radius) > 500)
      )
        throw Error(
          "Choose a map point and a whole-number radius from 1 to 500 km.",
        );
      const result = await requestRef.current(
        "/v1/me/travel-preferences",
        save ? "PATCH" : "GET",
        save
          ? {
              expected_user_id: userId,
              expected_revision: revision,
              latitude: enabled ? point!.latitude : null,
              longitude: enabled ? point!.longitude : null,
              radius_km: enabled ? Number(radius) : null,
            }
          : undefined,
      );
      if (live.current) {
        accept(result);
        setSuccess(
          save
            ? "Travel preferences saved."
            : "Latest travel preferences loaded.",
        );
      }
    } catch (e: any) {
      if (live.current)
        setError(e.message || "Could not save travel preferences.");
    } finally {
      pending.current = false;
      if (live.current) setBusy(false);
    }
  }
  const change = () => {
    setSuccess("");
    setError("");
  };
  return {
    point,
    enabled,
    radius,
    busy,
    error,
    success,
    loaded: revision !== null,
    setPoint: (p: MapPoint | null) => {
      change();
      setPoint(p);
    },
    setEnabled: (v: boolean) => {
      change();
      setEnabled(v);
    },
    setRadius: (v: string) => {
      change();
      setRadius(v);
    },
    save: () => run(true),
    reload: () => run(false),
  };
}
