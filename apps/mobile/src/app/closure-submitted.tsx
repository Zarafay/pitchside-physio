import React from "react";
import { ScrollView, Text, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Link } from "expo-router";
export default function ClosureSubmitted() {
  return (
    <SafeAreaView style={s.screen}>
      <ScrollView contentContainerStyle={s.content}>
        <Text accessibilityRole="header" style={s.title}>
          Account closure submitted
        </Text>
        <Text style={s.body}>
          If your confirmation was accepted, sign-in access is disabled and
          cleanup is in progress. A completion email will follow when cleanup
          finishes.
        </Text>
        <Text style={s.body}>
          Booking, payment and other retained records still require retention
          review. This is not confirmation of complete erasure.
        </Text>
        <Text style={s.body}>For help, contact Pitchside through the support form.</Text>
        <Link href="/" style={s.link}>
          Return home
        </Link>
      </ScrollView>
    </SafeAreaView>
  );
}
const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#f5f7f2" },
  content: { padding: 24 },
  title: {
    fontSize: 26,
    fontWeight: "700",
    color: "#284832",
    marginBottom: 20,
  },
  body: { fontSize: 16, lineHeight: 25, color: "#43533f", marginBottom: 18 },
  link: { fontSize: 17, color: "#166546", paddingVertical: 15 },
});

export { ScreenError as ErrorBoundary } from "../components/screen-error";
