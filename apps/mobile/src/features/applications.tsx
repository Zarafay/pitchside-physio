import React, { useEffect, useState } from "react";
import { useSession } from "../components/session";
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  ActivityIndicator,
} from "react-native";
import { router } from "expo-router";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function MyApplications({ request }: { request: Request }) {
  const { dataRevision } = useSession();
  const [data, setData] = useState<any>(null),
    [offset, setOffset] = useState(0),
    [revision, setRevision] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    if (busy) return;
    let active = true;
    request(`/v1/applications?offset=${offset}`)
      .then((d) => {
        if (active) {
          setData(d);
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request, offset, revision, dataRevision, busy]);
  function refresh() {
    setData(null);
    setError("");
    setRevision((x) => x + 1);
  }
  function page(next: number) {
    setData(null);
    setError("");
    setOffset(next);
  }
  async function withdraw(id: string) {
    setBusy(true);
    setError("");
    try {
      await request(`/v1/applications/${id}/status`, "POST", {
        status: "withdrawn",
      });
      refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const button = (title: string, onPress: () => void, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: busy || disabled }}
      disabled={busy || disabled}
      onPress={onPress}
      style={[s.button, (busy || disabled) && { opacity: 0.5 }]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={s.stack}>
      <Text style={s.title}>My applications</Text>
      <Text style={s.text}>
        Seasonal and yearly roles. Contracts and wages are agreed directly with
        the organisation.
      </Text>
      {button("Refresh applications", refresh)}
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!data ? (
        <ActivityIndicator accessibilityLabel="Loading applications" />
      ) : (
        <>
          {data.items.map((a: any) => (
            <View key={a.id} style={s.card}>
              <Text style={s.heading}>{a.title}</Text>
              <Text style={s.text}>
                {a.county} · {a.cover_type} role
              </Text>
              <Text style={s.text}>
                Application: {a.status} · Advert: {a.job_status}
              </Text>
              <Text style={s.text}>
                {a.rates} · {a.availability}
              </Text>
              {!!a.message && <Text style={s.text}>{a.message}</Text>}
              {a.can_open ? (
                button("View role", () =>
                  router.push(`/jobs/${a.job_id}` as any),
                )
              ) : (
                <Text style={s.text}>This advert is no longer available.</Text>
              )}
              {a.can_withdraw &&
                button("Withdraw application", () => void withdraw(a.id))}
            </View>
          ))}
          {!data.items.length && (
            <Text style={s.text}>No applications on this page.</Text>
          )}
          <Text style={s.text}>Page {offset / 25 + 1}</Text>
          {button(
            "Previous",
            () => page(Math.max(0, offset - 25)),
            offset === 0,
          )}
          {button("Next", () => page(offset + 25), !data.has_more)}
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 14 },
  title: { fontSize: 28, fontWeight: "700", color: "#173d32" },
  heading: { fontSize: 20, fontWeight: "700", color: "#173d32" },
  text: { fontSize: 15, lineHeight: 23, color: "#455b54" },
  error: { fontSize: 15, color: "#a52e2e" },
  card: {
    padding: 18,
    gap: 12,
    borderRadius: 18,
    backgroundColor: "white",
    borderColor: "#dce5df",
    borderWidth: 1,
  },
  button: {
    padding: 14,
    minHeight: 48,
    borderRadius: 12,
    backgroundColor: "#eaf1ec",
  },
  buttonText: { fontSize: 15, fontWeight: "600", color: "#173d32" },
});
