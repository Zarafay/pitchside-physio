import { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { irelandToUTC } from "@pitchside/contracts/time";
const when = (s: string) =>
  new Date(s).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function AdvertPeriod({
  job,
  request,
  onChange,
}: {
  job: any;
  request: (path: string, method?: string, body?: any) => Promise<any>;
  onChange: (job: any) => void;
}) {
  const [deadline, setDeadline] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const canSimulate =
    job.advert_checkout?.available === true &&
    job.advert_checkout?.mode === "local_simulator";
  if (job.cover_type === "fixture") return null;
  async function pay() {
    if (busy || !canSimulate) return;
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/jobs/${job.id}/${job.can_renew_advert ? "advert-renewal" : "advert-payment"}`,
        "POST",
        job.can_renew_advert
          ? {
              simulate: true,
              expected_policy_version: job.advert_policy?.version,
              expected_cycle: job.advert_cycle,
              requested_application_deadline: deadline
                ? irelandToUTC(deadline)
                : null,
            }
          : {
              simulate: true,
              expected_policy_version: job.advert_policy?.version,
            },
      );
      onChange(await request(`/v1/jobs/${job.id}`));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={s.box}>
      {job.application_deadline && (
        <Text style={s.text}>
          Applications close: {when(job.application_deadline)} (Ireland time).
        </Text>
      )}
      {job.advert_expires_at && (
        <Text style={s.text}>
          Paid period ends: {when(job.advert_expires_at)}. Existing applications
          are retained.
        </Text>
      )}
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {job.is_owner &&
        !canSimulate &&
        (job.status === "awaiting_payment" || job.can_renew_advert) && (
          <Text accessibilityRole="alert" style={s.text}>
            Advert payment is unavailable. Your advert has not been published.
            Try again later or contact support.
          </Text>
        )}
      {job.is_owner &&
        canSimulate &&
        (job.status === "awaiting_payment" || job.can_renew_advert) && (
          <>
            <Text style={s.text}>
              Local simulation: €
              {(job.advert_policy.price_minor / 100).toFixed(2)} /{" "}
              {job.advert_policy.duration_days} days. Provisional policy; no
              real money charged. Applications close at the earlier of your
              cutoff, the paid period end or the role end.
            </Text>
            {job.can_renew_advert && (
              <>
                <Text style={s.text}>
                  New application cutoff (optional, Ireland time)
                </Text>
                <TextInput
                  accessibilityLabel="New application cutoff"
                  style={s.input}
                  value={deadline}
                  onChangeText={setDeadline}
                  placeholder="YYYY-MM-DDTHH:mm"
                  autoCapitalize="none"
                />
                <Text style={s.text}>
                  Leave blank to use the new paid period, capped by the role
                  end.
                </Text>
              </>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: busy }}
              disabled={busy}
              style={s.button}
              onPress={() => void pay()}
            >
              <Text style={s.buttonText}>
                {busy
                  ? "Processing…"
                  : job.can_renew_advert
                    ? "Simulate advert renewal"
                    : "Simulate advert payment"}
              </Text>
            </Pressable>
          </>
        )}
      {job.is_owner &&
        job.status === "expired" &&
        !job.can_renew_advert &&
        job.advert_expires_at &&
        new Date(job.advert_expires_at) > new Date() && (
          <Text style={s.text}>
            The application cutoff has passed. Review existing candidates;
            renewal is available after the paid period ends.
          </Text>
        )}
    </View>
  );
}
const s = StyleSheet.create({
  box: { gap: 12 },
  text: { fontSize: 14, lineHeight: 22, color: "#344d42" },
  input: {
    borderWidth: 1,
    borderColor: "#ccd8d1",
    borderRadius: 8,
    padding: 12,
    color: "#173b2b",
  },
  button: { backgroundColor: "#176c47", padding: 14, borderRadius: 9 },
  buttonText: { color: "#fff", fontWeight: "600", textAlign: "center" },
  error: { color: "#a12622" },
});
