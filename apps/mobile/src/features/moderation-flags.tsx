import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { router } from "expo-router";
type API = (path: string, method?: string, body?: any) => Promise<any>;
function Button({
  label,
  onPress,
  disabled = false,
  selected = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={[s.button, selected && s.selected, disabled && { opacity: 0.5 }]}
    >
      <Text style={s.buttonText}>{label}</Text>
    </Pressable>
  );
}
function FlagDetail({
  flag,
  people,
  request,
  refresh,
}: {
  flag: any;
  people: any[];
  request: API;
  refresh: () => void;
}) {
  const [assignee, setAssignee] = useState<string | null>(flag.assigned_to),
    [due, setDue] = useState(flag.due_on || ""),
    [severity, setSeverity] = useState(flag.severity),
    [reason, setReason] = useState(""),
    [decision, setDecision] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [choosing, setChoosing] = useState(false),
    [history, setHistory] = useState<any[] | null>(null);
  async function save(resolve: boolean) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/admin/flags/${flag.id}/${resolve ? "resolve" : "review"}`,
        "POST",
        {
          version: flag.version,
          reason: resolve ? decision : reason,
          ...(!resolve
            ? { assigned_to: assignee, due_on: due.trim() || null, severity }
            : {}),
        },
      );
      refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function loadHistory() {
    setBusy(true);
    setError("");
    try {
      setHistory(await request(`/v1/admin/flags/${flag.id}/history`));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={s.stack}>
      {error ? (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      ) : null}
      {flag.state === "open" ? (
        <>
          <Text accessibilityRole="header" style={s.heading}>
            Review plan
          </Text>
          <Text style={s.label}>Assigned administrator</Text>
          <Button
            label={
              assignee
                ? people.find((p) => p.id === assignee)?.full_name ||
                  "Assignee unavailable"
                : "Unassigned"
            }
            onPress={() => setChoosing(!choosing)}
            disabled={busy}
          />
          {choosing && (
            <View style={s.stack}>
              <Button
                label="Leave unassigned"
                selected={!assignee}
                disabled={busy}
                onPress={() => {
                  setAssignee(null);
                  setChoosing(false);
                }}
              />
              {people.map((p) => (
                <Button
                  key={p.id}
                  label={p.full_name}
                  selected={assignee === p.id}
                  disabled={busy}
                  onPress={() => {
                    setAssignee(p.id);
                    setChoosing(false);
                  }}
                />
              ))}
            </View>
          )}
          <Text style={s.label}>Review by (Dublin date)</Text>
          <TextInput
            accessibilityLabel="Review deadline"
            placeholder="YYYY-MM-DD (optional)"
            value={due}
            onChangeText={setDue}
            editable={!busy}
            autoCapitalize="none"
            maxLength={10}
            style={s.input}
          />
          <Text style={s.small}>
            Overdue after this calendar day ends in Ireland.
          </Text>
          <Text style={s.label}>Severity</Text>
          <View style={s.row}>
            {["low", "medium", "high"].map((v) => (
              <Button
                key={v}
                label={v}
                selected={severity === v}
                disabled={busy}
                onPress={() => setSeverity(v)}
              />
            ))}
          </View>
          <Text style={s.label}>Reason for review plan</Text>
          <TextInput
            accessibilityLabel="Reason for review plan"
            multiline
            maxLength={2000}
            editable={!busy}
            value={reason}
            onChangeText={setReason}
            style={[s.input, s.multiline]}
          />
          <Button
            label="Save review plan"
            disabled={busy || reason.trim().length < 10}
            onPress={() => void save(false)}
          />
          <Text accessibilityRole="header" style={s.heading}>
            Resolve flag
          </Text>
          <TextInput
            accessibilityLabel="Resolution"
            placeholder="Record the decision"
            multiline
            maxLength={2000}
            editable={!busy}
            value={decision}
            onChangeText={setDecision}
            style={[s.input, s.multiline]}
          />
          <Button
            label="Resolve flag"
            disabled={busy || decision.trim().length < 10}
            onPress={() => void save(true)}
          />
        </>
      ) : (
        <>
          <Text style={s.label}>Resolution</Text>
          <Text style={s.body}>{flag.resolution}</Text>
        </>
      )}
      <Button
        label={history ? "Refresh review history" : "View review history"}
        disabled={busy}
        onPress={() => void loadHistory()}
      />
      {history && (
        <>
          <Text style={s.small}>Latest 50 private decisions.</Text>
          {history.map((h) => (
            <View style={s.history} key={h.id}>
              <Text style={s.label}>
                {h.event === "moderation.flag_resolved"
                  ? "Resolved"
                  : h.event === "moderation.flag_created"
                    ? "Created"
                    : "Review plan updated"}
              </Text>
              <Text style={s.small}>
                {h.actor_name || "Former administrator"} ·{" "}
                {new Date(h.created_at).toLocaleString("en-IE", {
                  timeZone: "Europe/Dublin",
                })}{" "}
                Dublin
              </Text>
              {h.detail.reason && <Text style={s.body}>{h.detail.reason}</Text>}
              {h.detail.due_on && (
                <Text style={s.small}>Review by {h.detail.due_on}</Text>
              )}
            </View>
          ))}
        </>
      )}
    </View>
  );
}
export function ModerationFlags({
  request,
  flagId,
}: {
  request: API;
  flagId?: string;
}) {
  const [filter, setFilter] = useState("mine"),
    [page, setPage] = useState(1),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState<{ key: string; data?: any; error?: string } | null>(null),
    [people, setPeople] = useState<any[]>([]),
    [message, setMessage] = useState("");
  const queryKey = JSON.stringify([flagId, filter, page, revision]);
  const data = result?.key === queryKey ? result.data : null;
  const error = result?.key === queryKey ? result.error : "";
  useEffect(() => {
    let live = true;
    const q = new URLSearchParams(
      flagId
        ? { flag: flagId, state: "all" }
        : {
            state: filter === "resolved" ? "resolved" : "open",
            assignment: filter === "mine" ? "mine" : "all",
            due: filter === "overdue" ? "overdue" : "all",
            page: String(page),
          },
    );
    Promise.all([
      request(`/v1/admin/flags/queue?${q}`),
      request("/v1/admin/flags/assignees"),
    ])
      .then(([d, p]) => {
        if (live) {
          setResult({ key: queryKey, data: d });
          setPeople(p);
        }
      })
      .catch((e) => {
        if (live) setResult({ key: queryKey, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [request, flagId, filter, page, revision, queryKey]);
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        {flagId ? "Flag review" : "Moderation flags"}
      </Text>
      <Text style={s.body}>
        Private staff reviews. Assignment and deadline updates use the same
        queue as the web admin.
      </Text>
      <Button
        label={flagId ? "All moderation flags" : "Staff workspace"}
        onPress={() =>
          router.replace(flagId ? "/admin/flags" : "/profile/workspace")
        }
      />
      {!flagId && (
        <View style={s.row}>
          {[
            ["mine", "Mine"],
            ["open", "Open"],
            ["overdue", "Overdue"],
            ["resolved", "Resolved"],
          ].map(([value, label]) => (
            <Button
              key={value}
              label={label}
              selected={filter === value}
              onPress={() => {
                setFilter(value);
                setPage(1);
                setMessage("");
              }}
            />
          ))}
        </View>
      )}
      {message ? (
        <Text accessibilityRole="alert" style={s.body}>
          {message}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      ) : null}
      <Button
        label="Refresh flags"
        onPress={() => {
          setRevision((v) => v + 1);
          setMessage("");
        }}
      />
      {!data && !error && (
        <Text style={s.small}>Loading moderation queue…</Text>
      )}
      {data && (
        <>
          <Text style={s.small}>{data.total} matching flags</Text>
          {!data.items.length && (
            <Text style={s.body}>
              No matching flags. Change the filter or return to the queue.
            </Text>
          )}
          {data.items.map((f: any) => (
            <View style={s.card} key={`${f.id}:${f.version}`}>
              <Text style={s.heading}>{f.subject || "Record unavailable"}</Text>
              <Text style={s.badge}>
                {f.severity.toUpperCase()} · {f.state.toUpperCase()}
              </Text>
              <Text style={s.body}>{f.reason}</Text>
              <Text style={s.small}>
                {f.assignee_name || "Unassigned"}
                {f.assigned_to && !f.assignee_available
                  ? " · Assignee unavailable"
                  : ""}
              </Text>
              <Text style={f.overdue ? s.error : s.small}>
                {f.overdue ? "Overdue · " : ""}
                {f.due_on ? `Review by ${f.due_on}` : "No deadline"}
              </Text>
              {flagId ? (
                <FlagDetail
                  flag={f}
                  people={people}
                  request={request}
                  refresh={() => {
                    setRevision((v) => v + 1);
                    setMessage("Review saved.");
                  }}
                />
              ) : (
                <Button
                  label="Open flag"
                  onPress={() =>
                    router.push(`/admin/flags?flag=${f.id}` as any)
                  }
                />
              )}
            </View>
          ))}
          {!flagId && (
            <View style={s.row}>
              <Button
                label="Previous page"
                disabled={data.page <= 1}
                onPress={() => setPage(data.page - 1)}
              />
              <Text style={s.small}>Page {data.page}</Text>
              <Button
                label="Next page"
                disabled={data.page * data.page_size >= data.total}
                onPress={() => setPage(data.page + 1)}
              />
            </View>
          )}
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 14 },
  title: { fontSize: 30, fontWeight: "900", color: "#15251F" },
  heading: { fontSize: 21, fontWeight: "800", color: "#15251F" },
  label: { fontSize: 14, fontWeight: "700", color: "#15251F" },
  body: { fontSize: 15, lineHeight: 23, color: "#33473C" },
  small: { fontSize: 12, lineHeight: 19, color: "#617067" },
  card: {
    backgroundColor: "#fff",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#dce5dd",
    padding: 18,
    gap: 14,
  },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
  button: {
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#b9cabc",
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 44,
  },
  selected: { backgroundColor: "#E1FA57", borderColor: "#b7d851" },
  buttonText: { fontSize: 14, fontWeight: "700", color: "#15251F" },
  badge: { fontSize: 12, fontWeight: "800", color: "#27624b" },
  input: {
    borderWidth: 1,
    borderColor: "#b9cabc",
    borderRadius: 10,
    padding: 12,
    fontSize: 15,
    color: "#15251F",
    minHeight: 46,
  },
  multiline: { minHeight: 90, textAlignVertical: "top" },
  error: { color: "#a02424", fontSize: 14, lineHeight: 21 },
  history: {
    borderLeftWidth: 3,
    borderLeftColor: "#b9cabc",
    paddingLeft: 12,
    gap: 8,
  },
});
