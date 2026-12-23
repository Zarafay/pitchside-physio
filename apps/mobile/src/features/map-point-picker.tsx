import { useState } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { WebView } from "react-native-webview";
import {
  mapFragment,
  mapMessage,
  type MapPoint,
} from "@pitchside/contracts/travel";
import { mobileApiURL as API } from "../api-url";
export type MapPickerProps = {
  value: MapPoint | null;
  onChange?: (p: MapPoint | null) => void;
  readOnly?: boolean;
  initiallyOpen?: boolean;
  radius?: number;
  label?: string;
  disabled?: boolean;
};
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
    [error, setError] = useState("");
  const uri = API + "/v1/maps/picker" + mapFragment(value, radius, readOnly),
    base = uri.split("#")[0];
  return (
    <View style={s.stack}>
      <Text style={s.label}>{label}</Text>
      <Text style={s.small}>
        {readOnly
          ? value
            ? "Pin supplied by the organiser. Confirm the meeting point before arrival."
            : "No venue pin supplied. Confirm the address with the organiser."
          : value
            ? `Point selected · ${value.latitude.toFixed(4)}, ${value.longitude.toFixed(4)}`
            : "No point selected"}
      </Text>
      <Pressable
        style={s.button}
        accessibilityRole="button"
        aria-expanded={open}
        disabled={disabled || (readOnly && !value)}
        onPress={() => {
          setError("");
          setOpen(!open);
        }}
      >
        <Text style={s.label}>
          {open
            ? "Close map"
            : readOnly
              ? "View venue map"
              : value
                ? "Change map point"
                : "Choose on map"}
        </Text>
      </Pressable>
      {value && !readOnly && (
        <Pressable
          style={s.button}
          accessibilityRole="button"
          disabled={disabled || (readOnly && !value)}
          onPress={() => {
            onChange?.(null);
            setOpen(false);
          }}
        >
          <Text>Clear point</Text>
        </Pressable>
      )}
      {open && (!readOnly || value) && (
        <>
          <Text style={s.small}>
            {readOnly
              ? "The pin stays fixed as you move the map. Map tiles are provided by OpenStreetMap."
              : value
                ? "Your pin is set. To adjust it, move the map and confirm the new centre."
                : "Zoom in, move the map to your location and confirm. Map tiles are provided by OpenStreetMap."}
          </Text>
          <View
            style={{ height: 380, borderRadius: 12, overflow: "hidden" }}
            pointerEvents={disabled ? "none" : "auto"}
          >
            <WebView
              key={uri}
              source={{ uri }}
              originWhitelist={[new URL(API).origin]}
              onShouldStartLoadWithRequest={(r) => r.url.split("#")[0] === base}
              onMessage={(e) => {
                if (
                  readOnly ||
                  disabled ||
                  e.nativeEvent.url.split("#")[0] !== base
                )
                  return;
                try {
                  const p = mapMessage(JSON.parse(e.nativeEvent.data));
                  if (p) {
                    onChange?.(p);
                    setOpen(false);
                  }
                } catch {}
              }}
              onError={() =>
                setError("Map could not load. Close it and try again.")
              }
              sharedCookiesEnabled={false}
              thirdPartyCookiesEnabled={false}
              javaScriptCanOpenWindowsAutomatically={false}
              allowsInlineMediaPlayback={false}
              applicationNameForUserAgent="PitchsidePhysioLocal/1.0"
            />
          </View>
          <Text style={s.small}>
            © OpenStreetMap contributors · openstreetmap.org/copyright
          </Text>
        </>
      )}
      {!!error && <Text accessibilityRole="alert">{error}</Text>}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 10 },
  label: { fontWeight: "700", color: "#15372c" },
  small: { fontSize: 13, lineHeight: 19, color: "#53615b" },
  button: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#d6dfd2",
    borderRadius: 10,
    padding: 12,
    alignItems: "center",
  },
});
