import { router } from "expo-router";
import { securityResponseError } from "@pitchside/contracts/security-response";
import { incidentPresentation } from "@pitchside/contracts/incident-presentation";
import { useEffect, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
const timestamp = (value: string) =>
  new Intl.DateTimeFormat("en-IE", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Dublin",
  }).format(new Date(value));
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function OperationalIncidents({
  request,
  initialFilter = "attention",
}: {
  request: Request;
  initialFilter?: string;
}) {
  const [filter, setFilter] = useState(
      ["attention", "open", "acknowledged", "recovered", "all"].includes(
        initialFilter,
      )
        ? initialFilter
        : "attention",
    ),
    [cursor, setCursor] = useState(""),
    [revision, reload] = useState(0),
    [result, setResult] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [notes, setNotes] = useState<Record<string, string>>({});
  const key = `${filter}:${cursor}:${revision}`;
  const data = result?.key === key ? result.data : null;
  const loadError = result?.key === key ? result.error : "";
  useEffect(() => {
    let active = true;
    request(
      `/v1/admin/queues/incidents?${new URLSearchParams({ filter, ...(cursor ? { after: cursor } : {}) })}`,
    )
      .then((value) => {
        if (active) {
          if (value.reset_required) setCursor("");
          else setResult({ key, data: value });
        }
      })
      .catch((e) => {
        if (active) setResult({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [request, filter, cursor, key]);
  async function acknowledge(row: any, resolve = false) {
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/admin/incidents/${row.id}/${resolve ? "security-resolution" : "acknowledge"}`,
        "POST",
        resolve
          ? {
              expected_version: row.security_report.version,
              public_note: notes[`${row.id}:public`],
            }
          : { revision: row.revision, reason: notes[row.id] },
      );
      reload((x) => x + 1);
    } catch (e: any) {
      setError(e.message);
      reload((x) => x + 1);
    } finally {
      setBusy(false);
    }
  }
  const action = (title: string, fn: () => void, disabled = false) => (
    <Pressable
      key={title}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={fn}
      style={[s.button, disabled && { opacity: 0.45 }]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={s.stack}>
      <Text style={s.title}>Operational incidents</Text>
      <Text style={s.body}>
        Acknowledge issues you are reviewing. Monitoring confirms service
        recovery; owner activity reports need an administrator response.
      </Text>
      <View style={s.filters}>
        {["attention", "open", "acknowledged", "recovered", "all"].map((f) =>
          action(
            f === "attention"
              ? "Needs attention"
              : f.charAt(0).toUpperCase() + f.slice(1),
            () => {
              setFilter(f);
              setCursor("");
            },
            busy || filter === f,
          ),
        )}
      </View>
      {!!(error || loadError) && (
        <Text accessibilityRole="alert" style={s.error}>
          {error || loadError}
        </Text>
      )}
      {action(
        "Refresh",
        () => {
          setError("");
          reload((x) => x + 1);
        },
        busy,
      )}
      {!data && !error && !loadError && <Text>Loading incidents…</Text>}
      {data?.items.length === 0 && <Text>No incidents in this view.</Text>}
      {data?.items.map((row: any) => (
        <View key={row.id} style={s.card}>
          <Text style={s.heading}>{incidentPresentation(row).title}</Text>
          <Text style={s.status}>{row.status}</Text>
          <Text style={s.body}>{incidentPresentation(row).detail}</Text>
          {row.security_report && (
            <Text style={s.body}>
              Owner-reported activity alert · Account reference:{" "}
              {row.security_report.user_id}. This report is not confirmed
              compromise.
            </Text>
          )}
          {!!row.security_report?.public_note && (
            <Text style={s.body}>
              Owner response: {row.security_report.public_note}
            </Text>
          )}
          {row.security_report?.status === "in_review" && (
            <>
              <Text style={s.body}>Response visible to account owner</Text>
              <TextInput
                accessibilityLabel="Response visible to account owner"
                multiline
                maxLength={2000}
                value={notes[`${row.id}:public`] || ""}
                onChangeText={(text) =>
                  setNotes({ ...notes, [`${row.id}:public`]: text })
                }
                style={s.input}
              />
              <Text style={s.body}>
                Describe the review outcome and next steps. Closing this review
                does not end sign-ins or certify the account is safe.
              </Text>
              {action(
                "Complete security review",
                () => void acknowledge(row, true),
                busy ||
                  !!securityResponseError(notes[`${row.id}:public`] || ""),
              )}
            </>
          )}
          {row.component === "email_capacity" &&
            action("Review email capacity", () =>
              router.push("/admin/email-capacity"),
            )}
          {row.component === "auth_email" &&
            action("Review Auth emails", () =>
              router.push("/admin/auth-email"),
            )}
          {row.component === "guest_email" &&
            action("Review guest emails", () =>
              router.push("/admin/guest-email"),
            )}
          <Text style={s.body}>
            Opened {timestamp(row.opened_at)} (Ireland)
          </Text>
          <Text style={s.body}>
            Last observed {timestamp(row.observed_at)} (Ireland)
          </Text>
          <Text style={s.body}>
            {row.status === "recovered"
              ? incidentPresentation(row).recovery
              : row.security_report
                ? "Acknowledgement starts administrator review and notifies the account owner. Complete the review with an owner-visible response."
                : "Acknowledgement records ownership. Monitoring confirms when the issue recovers."}
          </Text>
          {row.status === "open" && row.acknowledgement_due_at && (
            <Text style={s.body}>
              Acknowledge by {timestamp(row.acknowledgement_due_at)} (Ireland)
            </Text>
          )}
          {row.status === "open" && row.reminded_at && (
            <Text style={s.body}>Acknowledgement reminder issued.</Text>
          )}
          {row.acknowledged_at && (
            <Text style={s.body}>
              Acknowledged {timestamp(row.acknowledged_at)} (Ireland)
            </Text>
          )}
          {row.status === "open" && (
            <>
              <TextInput
                accessibilityLabel="Acknowledgement note"
                placeholder="How are you following up?"
                multiline
                maxLength={1000}
                value={notes[row.id] || ""}
                onChangeText={(text) => setNotes({ ...notes, [row.id]: text })}
                style={s.input}
              />
              {action(
                "Acknowledge incident",
                () => void acknowledge(row),
                busy || (notes[row.id] || "").trim().length < 10,
              )}
            </>
          )}
        </View>
      ))}
      {data && (
        <>
          <Text>{data.total} matching incidents</Text>
          <View style={s.filters}>
            {action("First page", () => setCursor(""), busy || !cursor)}
            {action(
              "Next page",
              () => setCursor(data.next_cursor),
              busy || !data.next_cursor,
            )}
          </View>
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 14 },
  title: { fontSize: 28, fontWeight: "800", color: "#15251f" },
  heading: { fontSize: 20, fontWeight: "700", textTransform: "capitalize" },
  body: { fontSize: 15, color: "#526058" },
  status: { fontSize: 13, textTransform: "capitalize", fontWeight: "700" },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  card: {
    backgroundColor: "#fff",
    borderRadius: 14,
    padding: 16,
    gap: 10,
    borderWidth: 1,
    borderColor: "#dce3df",
  },
  button: { backgroundColor: "#15251f", padding: 12, borderRadius: 10 },
  buttonText: { color: "#fff", fontWeight: "600" },
  input: {
    borderWidth: 1,
    borderColor: "#a8b9ae",
    borderRadius: 8,
    minHeight: 80,
    padding: 12,
    color: "#15251f",
  },
  error: { color: "#a02424" },
});
