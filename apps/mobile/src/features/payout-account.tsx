import { BankPayouts } from "./bank-payouts";
import React from "react";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  ActivityIndicator,
  Linking,
} from "react-native";
import { router } from "expo-router";
import { usePayoutAccount } from "@pitchside/contracts/use-payout-account";
export function PayoutAccount({
  request,
}: {
  request: (path: string, method?: string, body?: any) => Promise<any>;
}) {
  const v = usePayoutAccount(request, async (url) => {
    await Linking.openURL(url);
  });
  const button = (label: string, fn: () => void, primary = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: v.busy }}
      disabled={v.busy}
      onPress={fn}
      style={[s.button, primary && s.primary, v.busy && { opacity: 0.5 }]}
    >
      <Text style={s.label}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={s.stack}>
      <View style={s.hero}>
        <Text style={s.kicker}>PAYOUT SETTINGS</Text>
        <Text style={s.title}>{v.title}</Text>
        <Text style={s.light}>{v.detail}</Text>
        <Text style={s.badge}>Sandbox preview</Text>
      </View>
      {v.loading && (
        <ActivityIndicator accessibilityLabel="Loading payout settings" />
      )}
      {!!v.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {v.error}
        </Text>
      )}
      {!!v.notice && <Text style={s.body}>{v.notice}</Text>}
      {v.data && (
        <View style={s.card}>
          <Text style={s.heading}>Secure account setup</Text>
          <Text style={s.body}>
            Enter verification and bank details directly with Stripe. Pitchside
            does not collect them on this screen.
          </Text>
          {!v.data.available && (
            <Text style={s.notice}>
              Payout provider setup is not connected in this local preview. No
              real payout can be made.
            </Text>
          )}
          {!!v.data.account?.checked_at && (
            <Text style={s.body}>
              Last checked:{" "}
              {new Date(v.data.account.checked_at).toLocaleString("en-IE")}
            </Text>
          )}
          {v.data.available &&
            v.data.account?.create_error !== "review_required" &&
            button(
              "Continue with Stripe ↗",
              () => void v.act("onboarding"),
              true,
            )}
          {v.data.available &&
            v.data.account?.linked &&
            button("Check with provider", () => void v.act("refresh"))}
          {button("Reload status", () => void v.act("load"))}
          <Text style={s.body}>
            Returning from Stripe does not confirm setup or release a booking
            payment. Check the latest status here.
          </Text>
          {button("Get help with payouts", () => router.push("/support"))}
        </View>
      )}
      <BankPayouts request={request} />
      {!v.data && !v.loading && button("Try again", () => void v.act("load"))}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 16 },
  hero: { backgroundColor: "#142e26", padding: 24, borderRadius: 20, gap: 16 },
  kicker: {
    color: "#dfff59",
    fontSize: 12,
    fontWeight: "800",
    letterSpacing: 1.5,
  },
  title: { fontSize: 32, lineHeight: 35, fontWeight: "900", color: "#fff" },
  light: { color: "#dce7df", fontSize: 15, lineHeight: 23 },
  badge: {
    backgroundColor: "#dfff59",
    color: "#142e26",
    alignSelf: "flex-start",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 20,
    fontWeight: "800",
    fontSize: 12,
  },
  card: {
    backgroundColor: "#fff",
    padding: 20,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#e2e7df",
    gap: 16,
  },
  heading: { fontSize: 21, fontWeight: "800", color: "#142e26" },
  body: { fontSize: 14, lineHeight: 22, color: "#526059" },
  notice: {
    fontSize: 14,
    lineHeight: 21,
    backgroundColor: "#f0f4e8",
    padding: 14,
    borderRadius: 12,
    color: "#31432f",
  },
  button: {
    padding: 15,
    borderWidth: 1,
    borderColor: "#d6ded3",
    borderRadius: 12,
    alignItems: "center",
  },
  primary: { backgroundColor: "#dfff59", borderColor: "#dfff59" },
  label: { fontWeight: "800", fontSize: 15, color: "#142e26" },
  error: { color: "#a22222", fontSize: 14, lineHeight: 21 },
});
