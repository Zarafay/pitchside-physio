import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { router } from "expo-router";
import { useSession } from "../components/session";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
type Identity = { current_email: string; pending_email: string | null };
export function EmailIdentity({ request }: { request: Request }) {
  const { persist, setMe } = useSession();
  const [data, setData] = useState<Identity | null>(null),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [codes, setCodes] = useState({ current: "", new: "" }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const running = useRef(false);
  useEffect(() => {
    let active = true;
    void request("/v1/me/email")
      .then((v) => {
        if (active) {
          setData(v);
          setEmail(v.pending_email || "");
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request]);
  async function act(mailbox?: "current" | "new") {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await request(
        `/v1/me/email/${mailbox ? "verify" : "request"}`,
        "POST",
        mailbox
          ? { mailbox, code: codes[mailbox] }
          : { email: email.trim(), password },
      );
      if (result.complete) {
        await persist(null);
        setMe(null);
        router.replace("/profile");
        return;
      }
      setMessage(result.message);
      setCodes((previous) =>
        mailbox ? { ...previous, [mailbox]: "" } : { current: "", new: "" },
      );
      setData(await request("/v1/me/email"));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPassword("");
      setCodes((previous) =>
        mailbox ? { ...previous, [mailbox]: "" } : { current: "", new: "" },
      );
      setBusy(false);
      running.current = false;
    }
  }

  return (
    <View style={s.card}>
      <Text style={s.heading}>Email address</Text>
      <Text style={s.copy}>
        Your current address stays active until both addresses are confirmed.
        Then sign in again on your devices.
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!!message && (
        <Text accessibilityLiveRegion="polite" style={s.copy}>
          {message}
        </Text>
      )}
      {!data ? (
        <Text>Loading email settings…</Text>
      ) : (
        <>
          <Text style={s.label}>Current email: {data.current_email}</Text>
          <Text style={s.label}>New email address</Text>
          <TextInput
            accessibilityLabel="New email address"
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoComplete="email"
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={254}
            editable={!busy}
            style={s.input}
          />
          <Text style={s.label}>Current password</Text>
          <TextInput
            accessibilityLabel="Current password for email change"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoComplete="current-password"
            autoCapitalize="none"
            maxLength={200}
            editable={!busy}
            style={s.input}
          />
          <ActionButton
            label={
              busy
                ? "Please wait…"
                : data.pending_email
                  ? "Send fresh confirmation codes"
                  : "Send confirmation codes"
            }
            onPress={() => void act()}
            disabled={busy || !email || !password}
          />

          {!!data.pending_email && (
            <>
              <Text style={s.heading}>Confirm both addresses</Text>
              <Text style={s.copy}>Pending email: {data.pending_email}</Text>
              <Text style={s.copy}>
                Enter each latest six-digit code in its matching box. If you
                already confirmed one, continue with the other. Codes expire
                after 30 minutes.
              </Text>
              {(["current", "new"] as const).map((mailbox) => (
                <View key={mailbox}>
                  <Text style={s.label}>Code from {mailbox} email</Text>
                  <TextInput
                    accessibilityLabel={`Code from ${mailbox} email`}
                    value={codes[mailbox]}
                    onChangeText={(value) =>
                      setCodes({
                        ...codes,
                        [mailbox]: value.replace(/\D/g, "").slice(0, 6),
                      })
                    }
                    keyboardType="number-pad"
                    autoComplete="one-time-code"
                    maxLength={6}
                    editable={!busy}
                    style={s.input}
                  />
                  <ActionButton
                    label={`Confirm ${mailbox} email`}
                    onPress={() => void act(mailbox)}
                    disabled={busy || codes[mailbox].length !== 6}
                  />
                </View>
              ))}
            </>
          )}
        </>
      )}
    </View>
  );
}
function ActionButton({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[s.button, disabled && s.disabled]}
    >
      <Text style={s.buttonText}>{label}</Text>
    </Pressable>
  );
}
const s = StyleSheet.create({
  card: {
    backgroundColor: "#fff",
    borderWidth: 1,
    borderColor: "#dce5dc",
    borderRadius: 18,
    padding: 20,
    gap: 12,
    marginBottom: 20,
  },
  heading: { fontSize: 20, fontWeight: "700", color: "#173d2d" },
  copy: { fontSize: 14, lineHeight: 21, color: "#526457" },
  label: { fontSize: 14, fontWeight: "600", color: "#244733", marginTop: 8 },
  input: {
    borderWidth: 1,
    borderColor: "#bbcdbf",
    borderRadius: 10,
    padding: 13,
    fontSize: 16,
    color: "#173d2d",
    backgroundColor: "#fff",
    marginVertical: 6,
  },
  button: {
    backgroundColor: "#176c47",
    padding: 14,
    borderRadius: 10,
    alignItems: "center",
    marginVertical: 6,
  },
  buttonText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  disabled: { opacity: 0.5 },
  error: { color: "#a12626", fontSize: 14 },
});
