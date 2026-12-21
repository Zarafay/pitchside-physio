import { Pressable, StyleSheet, Text, View } from "react-native";
import { router } from "expo-router";
import { AppIcon } from "../components/app-icon";
import {
  staffWorkspaceSections,
  type WorkspaceAccess,
} from "./staff-workspace-options";

export function StaffWorkspaceLink() {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Open staff workspace"
      onPress={() => router.push("/profile/workspace")}
      style={({ pressed }) => [s.entry, pressed && s.pressed]}
    >
      <View style={s.entryIcon}>
        <AppIcon name="profile" color="#15251F" />
      </View>
      <View style={s.copy}>
        <Text style={s.entryTitle}>Staff workspace</Text>
        <Text style={s.entryDetail}>Your reviews, cases and operations</Text>
      </View>
      <AppIcon name="arrow" color="white" size={20} />
    </Pressable>
  );
}

export function StaffWorkspace({ access }: { access: WorkspaceAccess }) {
  const sections = staffWorkspaceSections(access);
  return (
    <View>
      <View style={s.badge}>
        <Text style={s.badgeText}>
          {access.is_admin ? "ADMINISTRATOR" : "STAFF WORKSPACE"}
        </Text>
      </View>
      <Text accessibilityRole="header" style={s.title}>
        {"Keep things\nmoving."}
      </Text>
      <Text style={s.intro}>
        Choose a workspace to review, follow up or help someone get back to
        their game.
      </Text>
      {sections.map((section) => (
        <View key={section.title} style={s.section}>
          <Text accessibilityRole="header" style={s.sectionTitle}>
            {section.title}
          </Text>
          <View style={s.list}>
            {section.items.map((item, index) => (
              <Pressable
                key={item.route}
                accessibilityRole="button"
                accessibilityLabel={item.title}
                onPress={() => router.push(item.route as any)}
                style={({ pressed }) => [
                  s.row,
                  index > 0 && s.separator,
                  pressed && s.pressed,
                ]}
              >
                <View style={s.icon}>
                  <AppIcon name={item.icon} size={21} />
                </View>
                <View style={s.copy}>
                  <Text style={s.itemTitle}>{item.title}</Text>
                  <Text style={s.itemDetail}>{item.description}</Text>
                </View>
                <AppIcon name="arrow" size={18} />
              </Pressable>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}
const s = StyleSheet.create({
  entry: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderRadius: 14,
    backgroundColor: "#15251F",
    padding: 16,
    marginBottom: 16,
    minHeight: 86,
  },
  entryIcon: {
    width: 40,
    height: 40,
    borderRadius: 11,
    backgroundColor: "#E1FA57",
    alignItems: "center",
    justifyContent: "center",
  },
  entryTitle: { color: "white", fontSize: 17, fontWeight: "800" },
  entryDetail: { color: "#C0CCC5", fontSize: 12, lineHeight: 18, marginTop: 3 },
  copy: { flex: 1 },
  pressed: { opacity: 0.75 },
  badge: {
    alignSelf: "flex-start",
    backgroundColor: "#E1FA57",
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginBottom: 16,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "800",
    letterSpacing: 0.8,
    color: "#15251F",
  },
  title: {
    fontSize: 36,
    lineHeight: 39,
    fontWeight: "900",
    letterSpacing: -1.2,
    color: "#15251F",
  },
  intro: {
    color: "#617067",
    fontSize: 14,
    lineHeight: 22,
    marginTop: 12,
    marginBottom: 28,
  },
  section: { marginBottom: 25 },
  sectionTitle: {
    color: "#15251F",
    fontSize: 19,
    fontWeight: "800",
    marginBottom: 11,
  },
  list: {
    borderRadius: 15,
    borderWidth: 1,
    borderColor: "#DFE5DF",
    overflow: "hidden",
    backgroundColor: "white",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
    padding: 14,
    minHeight: 82,
  },
  separator: { borderTopWidth: 1, borderTopColor: "#E8ECE7" },
  icon: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#F0F3ED",
  },
  itemTitle: {
    color: "#15251F",
    fontSize: 16,
    fontWeight: "700",
    lineHeight: 21,
  },
  itemDetail: { color: "#68756D", fontSize: 12, lineHeight: 18, marginTop: 3 },
});
