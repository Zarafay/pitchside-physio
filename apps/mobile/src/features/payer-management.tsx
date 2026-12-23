import React, { useEffect, useState } from "react";
import { useSession } from "../components/session";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { router } from "expo-router";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
const when = (v: string) =>
  new Date(v).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function PayerManagement({
  request,
  jobId,
}: {
  request: Request;
  jobId?: string;
}) {
  const { dataRevision } = useSession();
  const path = jobId ? `/v1/jobs/${jobId}/payer` : "/v1/payer-requests";
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [selected, setSelected] = useState("");
  useEffect(() => {
    if (busy) return;
    let active = true;
    request(path)
      .then((d) => {
        if (active) setData(d);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [path, request, dataRevision, busy]);
  async function act(url?: string, body?: any) {
    setBusy(true);
    setError("");
    try {
      if (url) await request(url, "POST", body);
      setData(await request(path));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const button = (text: string, fn: () => void, secondary = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      onPress={fn}
      style={[s.button, secondary && s.secondary, busy && s.disabled]}
    >
      <Text style={[s.buttonText, secondary && s.secondaryText]}>{text}</Text>
    </Pressable>
  );
  return (
    <View style={s.card}>
      <Text style={s.heading}>
        {jobId ? "Payment responsibility" : "Payment requests"}
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {button("Refresh requests", () => void act(), true)}
      {busy && <ActivityIndicator color="#15211D" />}
      {!data ? (
        <Text>Loading payer details…</Text>
      ) : jobId ? (
        <>
          <Text style={s.body}>Current payer: {data.current_payer_name}</Text>
          <Text style={s.body}>
            {data.ready
              ? "Ready for quote selection."
              : "Resolve the pending request or obtain fresh acceptance before selecting a quote."}
          </Text>
          <Text style={s.muted}>
            The team member must accept this fixture’s payment responsibility.
            No payment is taken now; they separately review and pay the selected
            quote.
          </Text>
          {data.can_propose && (
            <>
              <Text style={s.body}>Choose a team member</Text>
              {data.members.map((m: any) => (
                <Pressable
                  key={m.user_id}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected === m.user_id }}
                  disabled={busy}
                  onPress={() => setSelected(m.user_id)}
                  style={[s.option, selected === m.user_id && s.chosen]}
                >
                  <Text>
                    {selected === m.user_id ? "●" : "○"} {m.full_name} ·{" "}
                    {m.role}
                  </Text>
                </Pressable>
              ))}
              {!!selected &&
                button(
                  "Request acceptance",
                  () =>
                    void act(`/v1/jobs/${jobId}/payer-requests`, {
                      payer_id: selected,
                      job_version: data.job_version,
                    }),
                )}
            </>
          )}
          {data.requests.map((r: any) => (
            <View key={r.id} style={s.item}>
              <Text style={s.body}>
                {r.full_name} · {r.status}
              </Text>
              <Text style={s.muted}>
                Version {r.job_version} · Expires {when(r.expires_at)} (Ireland)
              </Text>
              {data.can_propose &&
                r.status === "pending" &&
                button(
                  "Cancel request",
                  () => void act(`/v1/payer-requests/${r.id}/cancel`, {}),
                  true,
                )}
            </View>
          ))}
          {button(
            "Requests sent to me",
            () => router.push("/payment-requests" as any),
            true,
          )}
        </>
      ) : (
        <>
          {!data.length && (
            <Text style={s.body}>
              No payment requests. Requests from your team’s owner or manager
              will appear here.
            </Text>
          )}
          {data.map((r: any) => (
            <View style={s.item} key={r.id}>
              <Text style={s.heading}>{r.title}</Text>
              <Text style={s.body}>
                {r.organisation_name} · {r.sport}
              </Text>
              <Text style={s.body}>
                {r.venue}, {r.county}
              </Text>
              <Text style={s.muted}>
                {r.status === "pending" && !r.can_respond
                  ? "No longer actionable"
                  : r.status}{" "}
                · Fixture version {r.job_version}
              </Text>
              <Text style={s.body}>
                Fixture: {when(r.starts_at)} – {when(r.ends_at)}
                {r.end_estimated && " (estimated end)"}
                {"\n"}Arrival: {when(r.arrival_at)}
                {"\n"}Request expires: {when(r.expires_at)}
                {"\n"}All times Ireland
              </Text>
              {!!r.budget && (
                <Text style={s.body}>
                  Advertised budget: €{(r.budget / 100).toFixed(2)}. The
                  selected quote may differ.
                </Text>
              )}
              <Text style={s.body}>
                Accepting means you agree to review and pay the selected quote
                for this fixture. No payment is taken now. Quote selection and
                payment are separate steps.
              </Text>
              {r.can_respond ? (
                <>
                  {button(
                    "Accept responsibility",
                    () =>
                      void act(`/v1/payer-requests/${r.id}/respond`, {
                        accept: true,
                        job_version: r.job_version,
                      }),
                  )}
                  {button(
                    "Decline request",
                    () =>
                      void act(`/v1/payer-requests/${r.id}/respond`, {
                        accept: false,
                        job_version: r.job_version,
                      }),
                    true,
                  )}
                </>
              ) : r.current_assignment ? (
                button(
                  "View bookings and payments",
                  () => router.push("/bookings"),
                  true,
                )
              ) : (
                <Text style={s.muted}>
                  A manager can send a fresh request if needed.
                </Text>
              )}
            </View>
          ))}
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  card: { backgroundColor: "#fff", borderRadius: 18, padding: 20, gap: 12 },
  heading: { fontSize: 21, fontWeight: "700", color: "#193d30" },
  body: { fontSize: 15, lineHeight: 23, color: "#29493e" },
  muted: { fontSize: 13, lineHeight: 20, color: "#63746c" },
  error: { color: "#973f2d", fontSize: 15 },
  button: {
    backgroundColor: "#15211D",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
  },
  buttonText: { color: "#fff", fontWeight: "700" },
  secondary: { backgroundColor: "#edf3ec" },
  secondaryText: { color: "#15211D" },
  disabled: { opacity: 0.5 },
  option: {
    padding: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#d7e2d6",
  },
  chosen: { backgroundColor: "#edf3ec", borderColor: "#15211D" },
  item: {
    gap: 10,
    borderTopWidth: 1,
    borderTopColor: "#d7e2d6",
    paddingTop: 18,
    marginTop: 6,
  },
});
