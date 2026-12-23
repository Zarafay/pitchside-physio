import { useEffect, useRef, useState } from "react";
import { mapFragment, mapMessage } from "@pitchside/contracts/travel";
import { mobileApiURL as API } from "../api-url";
import type { MapPickerProps } from "./map-point-picker";
export function MapPointPicker({
  value,
  onChange,
  radius,
  label = "Venue pin",
  disabled = false,
  readOnly = false,
  initiallyOpen = false,
}: MapPickerProps) {
  const [open, setOpen] = useState(initiallyOpen),
    frame = useRef<HTMLIFrameElement>(null),
    origin = new URL(API).origin;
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
  const button = {
    minHeight: 44,
    border: "1px solid #d6dfd2",
    borderRadius: 10,
    padding: 12,
    background: "#fff",
    font: "600 14px system-ui",
    color: "#15372c",
  };
  return (
    <div
      style={{ display: "grid", gap: 10, minWidth: 0, fontFamily: "system-ui" }}
    >
      <strong>{label}</strong>
      <span style={{ fontSize: 13, color: "#53615b" }}>
        {readOnly
          ? value
            ? "Pin supplied by the organiser. Confirm the meeting point before arrival."
            : "No venue pin supplied. Confirm the address with the organiser."
          : value
            ? `Point selected · ${value.latitude.toFixed(4)}, ${value.longitude.toFixed(4)}`
            : "No point selected"}
      </span>
      <button
        type="button"
        style={button}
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
          style={button}
          disabled={disabled || (readOnly && !value)}
          onClick={() => {
            onChange?.(null);
            setOpen(false);
          }}
        >
          Clear point
        </button>
      )}
      {open && (!readOnly || value) && (
        <>
          <span style={{ fontSize: 13, lineHeight: 1.5 }}>
            {readOnly
              ? "The pin stays fixed as you move the map. Map tiles are provided by OpenStreetMap."
              : value
                ? "Your pin is set. To adjust it, move the map and confirm the new centre."
                : "Zoom in, move the map to your location and confirm. Map tiles are provided by OpenStreetMap."}
          </span>
          <iframe
            key={mapFragment(value, radius, readOnly)}
            ref={frame}
            title={`${label} map`}
            src={API + "/v1/maps/picker" + mapFragment(value, radius, readOnly)}
            sandbox="allow-scripts allow-same-origin allow-popups"
            referrerPolicy="strict-origin-when-cross-origin"
            style={{
              width: "100%",
              height: 380,
              border: "1px solid #dce4d8",
              boxSizing: "border-box",
              borderRadius: 12,
              pointerEvents: disabled ? "none" : "auto",
            }}
          />
        </>
      )}
    </div>
  );
}
