import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { router } from "expo-router";
import { AppIcon } from "../components/app-icon";
import { counties, sports } from "../discovery";

export function GuestPitch() {
  const [sport, setSport] = useState(""),
    [county, setCounty] = useState("");
  const [open, setOpen] = useState("");
  return (
    <View style={s.search}>
      <Text style={s.heading}>Find work near you</Text>
      {(["Sport", "County"] as const).map((label) => {
        const bySport = label === "Sport",
          value = bySport ? sport : county,
          fallback = bySport ? "All sports" : "Anywhere in Ireland";
        return (
          <View key={label}>
            <Pressable
              style={s.row}
              accessibilityRole="button"
              accessibilityLabel={label + ", " + (value || fallback)}
              accessibilityState={{ expanded: label === open }}
              onPress={() => setOpen(open === label ? "" : label)}
            >
              <View style={{ flex: 1 }}>
                <Text style={s.field}>{label}</Text>
                <Text style={s.value}>{value || fallback}</Text>
              </View>
              <Text style={s.value}>{label === open ? "−" : "+"}</Text>
            </Pressable>
            {label === open && (
              <View style={s.tags}>
                {["", ...(bySport ? sports : counties)].map((v) => (
                  <Pressable
                    accessibilityRole="button"
                    key={v}
                    accessibilityState={{ selected: v === value }}
                    style={[s.tag, v === value && s.active]}
                    onPress={() => {
                      (bySport ? setSport : setCounty)(v);
                      setOpen("");
                    }}
                  >
                    <Text style={s.choice}>{v || fallback}</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        );
      })}
      <Pressable
        style={s.submit}
        accessibilityRole="button"
        onPress={() =>
          router.push({ pathname: "/discover", params: { sport, county } })
        }
      >
        <AppIcon name="search" color="white" size={20} />
        <Text style={[s.action, { color: "white" }]}>
          Explore opportunities
        </Text>
      </Pressable>
    </View>
  );
}
const s = StyleSheet.create({
  action: {
    fontSize: 15,
    fontWeight: "800",
    color: "#102F1F",
    textAlign: "center",
    flexShrink: 1,
  },
  search: {
    backgroundColor: "#F1F5ED",
    borderRadius: 18,
    padding: 17,
    marginTop: 14,
  },
  heading: {
    color: "#15211D",
    fontSize: 21,
    fontWeight: "800",
    letterSpacing: -0.7,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderColor: "#D1DFCF",
  },
  field: { fontSize: 12, color: "#4C654F", marginBottom: 2 },
  value: { fontSize: 16, fontWeight: "600", color: "#142B1C" },
  tags: { flexWrap: "wrap", flexDirection: "row", paddingVertical: 8, gap: 6 },
  tag: {
    paddingHorizontal: 13,
    paddingVertical: 11,
    minHeight: 43,
    borderRadius: 24,
    backgroundColor: "white",
    justifyContent: "center",
  },
  active: { backgroundColor: "#C7F27B" },
  choice: { color: "#173C29", fontSize: 14, fontWeight: "600" },
  submit: {
    backgroundColor: "#145039",
    padding: 14,
    borderRadius: 28,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
    gap: 10,
    marginTop: 16,
  },
});
