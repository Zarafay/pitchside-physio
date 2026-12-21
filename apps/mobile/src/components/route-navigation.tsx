import { router, usePathname } from "expo-router";
import { Pressable, StyleSheet } from "react-native";
import { parentDestination } from "@pitchside/contracts/navigation";
import { AppIcon } from "./app-icon";

/** Used inside the screen header, never as a second navigation bar. */
export function RouteBackButton() {
  const path = usePathname();
  if (["/", "/discover", "/requests", "/bookings", "/messages"].includes(path))
    return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Back"
      style={s.button}
      onPress={() =>
        router.canDismiss()
          ? router.dismiss()
          : router.replace(parentDestination(path, "mobile") as any)
      }
    >
      <AppIcon name="back" size={24} />
    </Pressable>
  );
}
const s = StyleSheet.create({
  button: {
    width: 44,
    height: 44,
    marginLeft: -12,
    alignItems: "center",
    justifyContent: "center",
  },
});
