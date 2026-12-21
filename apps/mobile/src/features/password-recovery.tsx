import React, { useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { router } from "expo-router";

export function PasswordRecovery({
  request,
  initialEmail,
}: {
  request: (path: string, method?: string, data?: any) => Promise<any>;
  initialEmail: string;
}) {
  const [email, setEmail] = useState(initialEmail);
  const [step, setStep] = useState<"request" | "reset" | "done">("request");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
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
  function clearSecrets() {
    setCode("");
    setPassword("");
    setConfirmation("");
  }
  async function send() {
    const result = await request("/auth/password-reset", "POST", {
      email: email.trim(),
    });
    setCode("");
    setStep("reset");
    setMessage(result.message);
  }
  const button = (title: string, onPress: () => void, secondary = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      onPress={onPress}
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
        {step === "done"
          ? "Password updated."
          : step === "reset"
            ? "A fresh start."
            : "Forgot your password?"}
      </Text>
      <Text style={s.body}>
        {step === "done"
          ? "Sign in with your new password. Previous sessions have been signed out. Your authenticator settings are unchanged."
          : "Recover your shared Pitchside account securely using a code sent to your email."}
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
      {step !== "done" && (
        <View style={s.card}>
          {step === "request" ? (
            <>
              {field("Email address", email, setEmail, {
                keyboardType: "email-address",
                autoCapitalize: "none",
                autoCorrect: false,
                autoComplete: "email",
              })}
              {button("Send recovery code", () => act(send))}
              {button(
                "I already have a code",
                () => {
                  setError("");
                  setStep("reset");
                },
                true,
              )}
            </>
          ) : (
            <>
              {field(
                "Email address",
                email,
                (value) => {
                  setEmail(value);
                  setCode("");
                },
                {
                  keyboardType: "email-address",
                  autoCapitalize: "none",
                  autoCorrect: false,
                  autoComplete: "email",
                },
              )}
              {field(
                "Recovery code",
                code,
                (value) => setCode(value.replace(/\D/g, "").slice(0, 6)),
                {
                  keyboardType: "number-pad",
                  autoComplete: "one-time-code",
                  maxLength: 6,
                },
              )}
              <Text style={s.body}>
                Use your latest code within 30 minutes.
              </Text>
              {field("New password", password, setPassword, {
                secureTextEntry: true,
                autoComplete: "new-password",
                maxLength: 200,
              })}
              {field("Confirm new password", confirmation, setConfirmation, {
                secureTextEntry: true,
                autoComplete: "new-password",
                maxLength: 200,
              })}
              <Text style={s.body}>
                Use at least 12 characters. You will sign in again on all
                devices.
              </Text>
              {button("Set new password", () =>
                act(async () => {
                  if (password.length < 12)
                    throw new Error(
                      "Use at least 12 characters for your new password.",
                    );
                  if (password !== confirmation)
                    throw new Error("The passwords do not match.");
                  await request("/auth/recover-code", "POST", {
                    email: email.trim(),
                    code,
                    password,
                  });
                  clearSecrets();
                  setStep("done");
                }),
              )}
              {button("Resend recovery code", () => act(send), true)}
            </>
          )}
          <Text style={s.body}>
            Use the latest recovery email. Check your spam folder if it has not
            arrived.
          </Text>
        </View>
      )}
      {step === "done" && button("Sign in", () => router.replace("/profile"))}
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
});
