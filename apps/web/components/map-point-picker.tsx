"use client";
import { useEffect, useRef, useState } from "react";
import {
  mapFragment,
  mapMessage,
  type MapPoint,
} from "@pitchside/contracts/travel";
export function MapPointPicker({
  value,
  onChange,
  radius,
  label = "Venue pin",
  disabled = false,
  readOnly = false,
  initiallyOpen = false,
}: {
  value: MapPoint | null;
  onChange?: (p: MapPoint | null) => void;
  readOnly?: boolean;
  initiallyOpen?: boolean;
  radius?: number;
  label?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen),
    frame = useRef<HTMLIFrameElement>(null);
  const origin = process.env.PITCHSIDE_MAP_ORIGIN || (typeof window === "undefined" ? "" : window.location.origin);
  useEffect(() => {
    const receive = (e: MessageEvent) => {
      if (
        readOnly ||
        disabled ||
        e.origin !== origin ||
        e.source !== frame.current?.contentWindow
      )
        return;
      const p = mapMessage(e.data);
      if (p) {
        onChange?.(p);
        setOpen(false);
      }
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [readOnly, disabled, onChange, origin]);
  return (
    <div className="stack" style={{ minWidth: 0 }}>
      <strong>{label}</strong>
      <p className="small muted">
        {readOnly
          ? value
            ? "Pin supplied by the organiser. Confirm the meeting point before arrival."
            : "No venue pin supplied. Confirm the address with the organiser."
          : value
            ? `Point selected · ${value.latitude.toFixed(4)}, ${value.longitude.toFixed(4)}`
            : "No point selected"}
      </p>
      <div className="row gap wrap">
        <button
          type="button"
          className="button secondary"
          disabled={disabled || (readOnly && !value)}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open
            ? "Close map"
            : readOnly
              ? "View venue map"
              : value
                ? "Change map point"
                : "Choose on map"}
        </button>
        {value && !readOnly && (
          <button
            type="button"
            className="button secondary"
            disabled={disabled || (readOnly && !value)}
            onClick={() => {
              onChange?.(null);
              setOpen(false);
            }}
          >
            Clear point
          </button>
        )}
      </div>
      {open && (!readOnly || value) && (
        <>
          <p className="small muted">
            {readOnly
              ? "The pin stays fixed as you move the map. Map tiles are provided by OpenStreetMap."
              : value
                ? "Your pin is set. To adjust it, move the map and confirm the new centre."
                : "Zoom in, move the map to your location and confirm. Map tiles are provided by OpenStreetMap."}
          </p>
          <iframe
            key={mapFragment(value, radius, readOnly)}
            ref={frame}
            title={`${label} map`}
            src={
              origin +
              "/api/v1/maps/picker" +
              mapFragment(value, radius, readOnly)
            }
            sandbox="allow-scripts allow-same-origin allow-popups"
            referrerPolicy="strict-origin-when-cross-origin"
            style={{
              width: "100%",
              height: 380,
              border: "1px solid #dce4d8",
              borderRadius: 12,
              pointerEvents: disabled ? "none" : "auto",
            }}
          />
        </>
      )}
    </div>
  );
}
