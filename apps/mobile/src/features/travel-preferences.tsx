import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { useTravelPreferences } from "@pitchside/contracts/use-travel-preferences";
import { travelExplanation } from "@pitchside/contracts/travel";
import { MapPointPicker } from "./map-point-picker";
export function TravelPreferences({
  userId,
  request,
}: {
  userId: string;
  request: (p: string, m?: string, b?: any) => Promise<any>;
}) {
  const e = useTravelPreferences(userId, request);
  return (
    <View style={s.card}>
      <Text style={s.heading}>Your travel area</Text>
      <Text style={s.small}>{travelExplanation}</Text>
      <Pressable
        accessibilityRole="checkbox"
        aria-checked={e.enabled}
        accessibilityState={{
          checked: e.enabled,
          disabled: e.busy || !e.loaded,
        }}
        disabled={e.busy || !e.loaded}
        style={s.button}
        onPress={() => e.setEnabled(!e.enabled)}
      >
        <Text style={s.label}>
          {e.enabled ? "✓ " : ""}Use a travel radius for job alerts
        </Text>
      </Pressable>
      {e.enabled ? (
        <>
          <MapPointPicker
            value={e.point}
            onChange={e.setPoint}
            radius={Number(e.radius)}
            label="Private base location"
            disabled={e.busy}
          />
          <Text style={s.label}>Travel radius (km)</Text>
          <TextInput
            accessibilityLabel="Travel radius (km)"
            value={e.radius}
            onChangeText={e.setRadius}
            keyboardType="number-pad"
            maxLength={3}
            editable={!e.busy}
            style={s.input}
          />
        </>
      ) : (
        <Text style={s.small}>
          County preferences apply. Saving with radius off removes your saved
          base location.
        </Text>
      )}
      <Pressable
        style={[
          s.button,
          {
            backgroundColor: "#1c604a",
            opacity: e.busy || !e.loaded ? 0.5 : 1,
          },
        ]}
        accessibilityRole="button"
        disabled={e.busy || !e.loaded}
        onPress={() => void e.save()}
      >
        <Text style={{ color: "#fff", fontWeight: "700" }}>
          {e.busy ? "Loading…" : "Save travel preferences"}
        </Text>
      </Pressable>
      {!!e.error && (
        <>
          <Text accessibilityRole="alert">{e.error}</Text>
          <Pressable
            style={s.button}
            accessibilityRole="button"
            disabled={e.busy}
            onPress={() => void e.reload()}
          >
            <Text>Reload travel preferences</Text>
          </Pressable>
        </>
      )}
      {!!e.success && <Text accessibilityLiveRegion="polite">{e.success}</Text>}
    </View>
  );
}
const s = StyleSheet.create({
  card: {
    padding: 20,
    gap: 14,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "#dce4d8",
    backgroundColor: "#fff",
  },
  heading: { fontSize: 22, fontWeight: "800", color: "#15372c" },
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
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: "#d6dfd2",
    borderRadius: 10,
    padding: 12,
    color: "#15372c",
  },
});
