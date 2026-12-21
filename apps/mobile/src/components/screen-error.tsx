import { router, type ErrorBoundaryProps } from "expo-router";
import { View, Text, Pressable, StyleSheet } from "react-native";
export function ScreenError({ retry }: ErrorBoundaryProps) {
  return (
    <View style={s.screen}>
      <Text accessibilityRole="header" style={s.title}>
        Let’s get you moving again.
      </Text>
      <Text style={s.body}>
        This screen could not load. Try again, or return home.
      </Text>
      <Pressable
        accessibilityRole="button"
        style={s.button}
        onPress={() => void retry()}
      >
        <Text style={s.buttonText}>Try again</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        style={s.home}
        onPress={() => router.dismissTo("/")}
      >
        <Text style={s.body}>Back to home</Text>
      </Pressable>
    </View>
  );
}
const s = StyleSheet.create({
  screen: {
    flex: 1,
    padding: 24,
    justifyContent: "center",
    backgroundColor: "#F8F9F6",
  },
  title: {
    fontSize: 30,
    fontWeight: "800",
    color: "#15211D",
    marginBottom: 16,
  },
  body: { fontSize: 16, lineHeight: 24, color: "#52635A" },
  button: {
    minHeight: 48,
    backgroundColor: "#15211D",
    padding: 15,
    borderRadius: 12,
    marginTop: 24,
  },
  buttonText: { color: "white", textAlign: "center", fontWeight: "700" },
  home: { minHeight: 48, paddingVertical: 15, alignItems: "center" },
});
