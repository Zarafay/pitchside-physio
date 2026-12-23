import { useState } from "react";
import { Pressable, Text, View, StyleSheet } from "react-native";
import { counties } from "@pitchside/contracts/cover";

export function CoverOptions({
  choices,
  selected,
  onSelect,
}: {
  choices: readonly string[];
  selected: string | string[];
  onSelect: (item: string) => void;
}) {
  return (
    <View style={styles.options}>
      {choices.map((item) => {
        const multi = Array.isArray(selected);
        const active = multi ? selected.includes(item) : selected === item;
        return (
          <Pressable
            key={item}
            accessibilityRole={multi ? "checkbox" : "radio"}
            accessibilityState={{ checked: active }}
            onPress={() => onSelect(item)}
            style={[styles.choice, active && styles.active]}
          >
            <Text style={styles.text}>
              {active ? "✓ " : ""}
              {item}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function CoverCounty({
  value,
  onChange,
  label = "County",
}: {
  value: string;
  onChange: (county: string) => void;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={styles.choice}
      >
        <Text style={styles.text}>
          {label} · {value} {open ? "▴" : "▾"}
        </Text>
      </Pressable>
      {open && (
        <CoverOptions
          choices={counties}
          selected={value}
          onSelect={(c) => {
            onChange(c);
            setOpen(false);
          }}
        />
      )}
    </>
  );
}
const styles = StyleSheet.create({
  options: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#d7e2d6",
    borderRadius: 10,
    padding: 12,
    justifyContent: "center",
  },
  active: { backgroundColor: "#f1f6e9", borderColor: "#6e985b" },
  text: { fontWeight: "600", color: "#193d30" },
});
