import { router } from "expo-router";
import { useSession } from "../components/session";
import React, { useEffect, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function AccountDeletion({ request }: { request: Request }) {
  const { persist, setMe } = useSession();
  const [data, setData] = useState<any>(null),
    [password, setPassword] = useState(""),
    [ack, setAck] = useState(false),
    [retain, setRetain] = useState(false),
    [confirmation, setConfirmation] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void request("/v1/me/deletion")
      .then((v) => {
        if (active) setData(v);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request]);
  async function act(kind: "request" | "cancel" | "refresh" | "confirm") {
    setBusy(true);
    setError("");
    try {
      if (kind === "confirm") {
        await request(`/v1/me/deletion/${data.request.id}/confirm`, "POST", {
          password,
          version: data.request.version,
          acknowledge_retention: retain,
          confirmation,
        });
        await persist(null);
        setMe(null);
        router.replace("/closure-submitted");
        return;
      }
      if (kind !== "refresh")
        await request(
          kind === "request"
            ? "/v1/me/deletion"
            : `/v1/me/deletion/${data.request.id}/cancel`,
          "POST",
          kind === "request" ? { password, acknowledge: ack } : { password },
        );
      setData(await request("/v1/me/deletion"));
      setAck(false);
      setRetain(false);
      setConfirmation("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPassword("");
      setBusy(false);
    }
  }
  const pending = data?.request && data.request.status !== "cancelled";
  const ready = data?.request?.status === "ready";
  const button = (
    name: string,
    kind: "request" | "cancel" | "refresh" | "confirm",
    disabled = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: busy || disabled }}
      disabled={busy || disabled}
      onPress={() => void act(kind)}
      style={[s.button, (busy || disabled) && { opacity: 0.5 }]}
    >
      <Text style={s.buttonText}>{name}</Text>
    </Pressable>
  );
  return (
    <View style={s.card}>
      <Text style={s.title}>Account deletion</Text>
      <Text style={s.body}>
        Request a review to delete your account. Outstanding club, booking and
        payment responsibilities must be resolved, and required retention
        reviewed. Your account stays open during review. No data is erased by
        submitting this request.
      </Text>
      <Text style={s.body}>
        Download your account export first if you need a copy. After review, you
        can confirm permanent account closure. Some records are retained;
        complete erasure and the final retention policy still require review.
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {data?.request && (
        <>
          <Text accessibilityLiveRegion="polite" style={s.body}>
            Request status: {data.request.status}
          </Text>
          {pending && (
            <Text style={s.body}>
              Next review by{" "}
              {new Date(data.request.review_due_at).toLocaleDateString(
                "en-IE",
                { timeZone: "Europe/Dublin" },
              )}{" "}
              (Ireland). This is a review target, not a deletion date.
            </Text>
          )}
          {pending && !!data.request.public_note && (
            <Text style={s.body}>{data.request.public_note}</Text>
          )}
        </>
      )}
      {data && (
        <>
          <Text style={s.label}>Current items for review</Text>
          {Object.entries(data.counts)
            .filter(([, n]) => Number(n) > 0)
            .map(([k, n]) => (
              <Text key={k} style={s.body}>
                {k === "assigned_support_cases"
                  ? "Assigned support cases to resolve or hand over"
                  : k === "payout_account_review"
                    ? "Payout account reconciliation and closure review"
                    : k.replaceAll("_", " ")}
                : {String(n)}
              </Text>
            ))}
          <Text style={s.body}>
            Retention and erasure policy review is still required, including
            when no activity is outstanding.
          </Text>
        </>
      )}
      {button("Refresh deletion status", "refresh")}
      <Text style={s.label}>Confirm password for deletion request</Text>
      <TextInput
        accessibilityLabel="Confirm password for deletion request"
        secureTextEntry
        autoComplete="current-password"
        autoCapitalize="none"
        autoCorrect={false}
        value={password}
        onChangeText={setPassword}
        editable={!busy}
        style={s.input}
      />
      {!pending && (
        <Pressable
          accessibilityRole="checkbox"
          accessibilityLabel="I understand this requests a review and does not immediately erase my account"
          accessibilityState={{ checked: ack, disabled: busy }}
          disabled={busy}
          onPress={() => setAck(!ack)}
        >
          <Text style={s.body}>
            {ack ? "☑" : "☐"} I understand this requests a review and does not
            immediately erase my account.
          </Text>
        </Pressable>
      )}
      {ready && (
        <View>
          <Text style={s.title}>Confirm permanent account closure</Text>
          <Text style={s.body}>{data.closure_policy.notice}</Text>
          <Text style={s.body}>
            Confirmation available until{" "}
            {new Date(data.request.ready_until).toLocaleString("en-IE", {
              timeZone: "Europe/Dublin",
            })}{" "}
            (Ireland). New outstanding responsibilities can prevent closure.
          </Text>
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: retain, disabled: busy }}
            disabled={busy}
            onPress={() => setRetain(!retain)}
          >
            <Text style={s.body}>
              {retain ? "☑" : "☐"} I understand access removal is permanent and
              the records described above will be retained.
            </Text>
          </Pressable>
          <Text style={s.label}>Type CLOSE to confirm</Text>
          <TextInput
            accessibilityLabel="Type CLOSE to confirm"
            value={confirmation}
            onChangeText={setConfirmation}
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect={false}
            editable={!busy}
            style={s.input}
          />
          {button(
            "Permanently close my account",
            "confirm",
            !password || !retain || confirmation !== "CLOSE",
          )}
        </View>
      )}
      {button(
        pending ? "Cancel deletion request" : "Request account deletion",
        pending ? "cancel" : "request",
        !password || (!pending && !ack),
      )}
    </View>
  );
}
const s = StyleSheet.create({
  card: {
    backgroundColor: "white",
    padding: 20,
    borderRadius: 12,
    marginVertical: 16,
  },
  title: {
    fontSize: 21,
    fontWeight: "700",
    color: "#15211D",
    marginBottom: 16,
  },
  body: { fontSize: 14, lineHeight: 22, color: "#65765f", marginBottom: 14 },
  label: { fontSize: 15, fontWeight: "600", color: "#15211D", marginTop: 14 },
  input: {
    borderWidth: 1,
    borderColor: "#cbd4ca",
    borderRadius: 8,
    padding: 12,
    marginVertical: 12,
  },
  button: {
    borderWidth: 1,
    borderColor: "#15211D",
    padding: 14,
    borderRadius: 9,
    marginTop: 10,
  },
  buttonText: { color: "#15211D", fontWeight: "700", textAlign: "center" },
  error: { color: "#a33131", marginBottom: 12 },
});
