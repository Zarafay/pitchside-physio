import { hosted } from "../api-url";
import React, { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { router } from "expo-router";

export function AccountOnboarding({
  next,
  verify,
  request,
  persist,
}: {
  next?: string;
  verify: boolean;
  request: (path: string, method?: string, data?: any) => Promise<any>;
  persist: (session: any) => Promise<void>;
}) {
  const [verifying, setVerifying] = useState(verify);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [county, setCounty] = useState("Dublin");
  const [profession, setProfession] = useState("Club organiser");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await fn();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const button = (title: string, onPress: () => void, secondary = false) => (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={busy}
      style={[s.button, secondary && s.secondary, busy && { opacity: 0.5 }]}
    >
      <Text style={[s.buttonText, secondary && s.secondaryText]}>{title}</Text>
    </Pressable>
  );
  const field = (
    label: string,
    value: string,
    set: (v: string) => void,
    extra: any = {},
  ) => (
    <View>
      <Text style={s.label}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={set}
        editable={!busy}
        style={s.input}
        {...extra}
      />
    </View>
  );
  return (
    <>
      <Text style={s.title}>
        {verifying ? "Check your email." : "Join the sidelines."}
      </Text>
      <Text style={s.body}>
        {verifying
          ? "Enter the six-digit code from your latest verification email. The code expires after 30 minutes."
          : hosted
            ? "We’ll email you a six-digit code. Use test details and keep personal documents off this app."
            : "Create your shared Pitchside account for the website and app."}
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!!message && (
        <Text accessibilityLiveRegion="polite" style={s.notice}>
          {message}
        </Text>
      )}
      <View style={s.card}>
        {!verifying && (
          <>
            {field("Full name", name, setName, {
              autoComplete: "name",
              maxLength: 100,
            })}
            {field("County", county, setCounty, { maxLength: 60 })}
            <Text style={s.label}>I’m joining as</Text>
            {[
              "Club organiser",
              "Physiotherapist",
              "Athletic therapist",
              "Physical therapist",
              "Sports therapist",
              "Other practitioner",
              "Student",
            ].map((p) => (
              <Pressable
                key={p}
                accessibilityRole="radio"
                accessibilityState={{
                  checked: profession === p,
                  disabled: busy,
                }}
                disabled={busy}
                onPress={() => setProfession(p)}
                style={s.choice}
              >
                <Text style={s.choiceText}>
                  {profession === p ? "●" : "○"} {p}
                </Text>
              </Pressable>
            ))}
          </>
        )}
        {field("Email address", email, setEmail, {
          keyboardType: "email-address",
          autoCapitalize: "none",
          autoCorrect: false,
          autoComplete: "email",
        })}
        {verifying ? (
          field(
            "Verification code",
            code,
            (v) => setCode(v.replace(/\D/g, "").slice(0, 6)),
            {
              keyboardType: "number-pad",
              autoComplete: "one-time-code",
              maxLength: 6,
            },
          )
        ) : (
          <>
            {field("Password", password, setPassword, {
              secureTextEntry: true,
              autoComplete: "new-password",
            })}
            <Text style={s.body}>Use at least 12 characters.</Text>
          </>
        )}
        {button(verifying ? "Verify email & continue" : "Create account", () =>
          act(async () => {
            if (verifying) {
              const result = await request("/auth/verify-email", "POST", {
                email: email.trim(),
                code,
                native: true,
              });
              setCode("");
              await persist(result.session);
              router.replace(
                (next ||
                  (profession === "Club organiser" ? "/" : "/discover")) as any,
              );
            } else {
              const result = await request("/auth/register", "POST", {
                email: email.trim(),
                password,
                full_name: name.trim(),
                county: county.trim(),
                profession,
              });
              setPassword("");
              setVerifying(true);
              setMessage(result.message);
            }
          }),
        )}
        {verifying &&
          button(
            "Resend verification code",
            () =>
              act(async () => {
                const result = await request(
                  "/auth/resend-verification",
                  "POST",
                  { email: email.trim() },
                );
                setMessage(result.message);
              }),
            true,
          )}
        {button(
          "Already a member? Sign in",
          () =>
            router.replace(
              (next
                ? "/profile?next=" + encodeURIComponent(next)
                : "/profile") as any,
            ),
          true,
        )}
        <Text style={s.body}>
          Use the latest email if you requested another code. Check your spam
          folder if it has not arrived.
        </Text>
      </View>
    </>
  );
}
const s = StyleSheet.create({
  title: {
    fontSize: 32,
    fontWeight: "800",
    color: "#203e2e",
    marginVertical: 18,
    letterSpacing: -1,
  },
  label: { fontSize: 15, fontWeight: "600", color: "#15211D", marginBottom: 8 },
  body: { fontSize: 14, lineHeight: 22, color: "#65765f", marginBottom: 18 },
  card: {
    backgroundColor: "white",
    padding: 20,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e0e6d9",
    marginBottom: 20,
  },
  input: {
    borderWidth: 1,
    borderColor: "#d7dfce",
    borderRadius: 8,
    padding: 14,
    color: "#203e2e",
    fontSize: 16,
    marginBottom: 16,
    minHeight: 50,
  },
  button: {
    backgroundColor: "#15211D",
    borderRadius: 8,
    padding: 15,
    alignItems: "center",
    marginBottom: 12,
  },
  buttonText: { color: "white", fontSize: 14, fontWeight: "700" },
  secondary: { backgroundColor: "#eaf0e3" },
  secondaryText: { color: "#15211D" },
  error: {
    backgroundColor: "#fff0eb",
    padding: 14,
    borderRadius: 8,
    color: "#963a26",
    marginBottom: 16,
  },
  notice: {
    backgroundColor: "#e5efda",
    padding: 14,
    borderRadius: 8,
    color: "#245535",
    marginBottom: 16,
  },
  choice: {
    minHeight: 44,
    justifyContent: "center",
    paddingHorizontal: 8,
    marginBottom: 4,
  },
  choiceText: { color: "#15211D", fontSize: 15 },
});
