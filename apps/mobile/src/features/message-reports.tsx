import React, { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { router } from "expo-router";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
const style = StyleSheet.create({
  box: { padding: 16, gap: 12, backgroundColor: "#fff", borderRadius: 12 },
  title: { fontSize: 20, fontWeight: "700", color: "#183f2c" },
  text: { fontSize: 15, color: "#203c2d" },
  input: {
    borderWidth: 1,
    borderColor: "#a8b9ae",
    borderRadius: 8,
    padding: 12,
    minHeight: 80,
    color: "#203c2d",
  },
  button: {
    padding: 12,
    borderWidth: 1,
    borderColor: "#176c47",
    borderRadius: 8,
  },
  active: { backgroundColor: "#e0f2e7" },
  error: { color: "#a02424" },
});
function Action({
  children,
  onPress,
  disabled = false,
  selected = false,
}: {
  children: React.ReactNode;
  onPress: () => void;
  disabled?: boolean;
  selected?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected }}
      disabled={disabled}
      style={[
        style.button,
        selected && style.active,
        disabled && { opacity: 0.5 },
      ]}
      onPress={onPress}
    >
      <Text style={style.text}>{children}</Text>
    </Pressable>
  );
}
export function ReportMessage({
  id,
  request,
}: {
  id: string;
  request: Request;
}) {
  const [open, setOpen] = useState(false),
    [category, setCategory] = useState("abuse"),
    [description, setDescription] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [receipt, setReceipt] = useState("");
  return !open ? (
    <Action onPress={() => setOpen(true)}>Report message</Action>
  ) : (
    <View style={style.box}>
      {receipt ? (
        <>
          <Text>Report received.</Text>
          <Action
            onPress={() => router.push(`/message-reports?id=${receipt}` as any)}
          >
            View your report
          </Action>
        </>
      ) : (
        <>
          <Text style={style.title}>Report this message</Text>
          <Text>
            Only the review team can see your report. Avoid medical records or
            unnecessary personal details.
          </Text>
          {["abuse", "privacy", "spam", "safety", "other"].map((x) => (
            <Action
              key={x}
              disabled={busy}
              selected={category === x}
              onPress={() => setCategory(x)}
            >
              {x}
            </Action>
          ))}
          <TextInput
            accessibilityLabel="Report description"
            placeholder="What should we review?"
            multiline
            maxLength={2000}
            editable={!busy}
            value={description}
            onChangeText={setDescription}
            style={style.input}
          />
          {!!error && (
            <Text accessibilityRole="alert" style={style.error}>
              {error}
            </Text>
          )}
          <Action
            disabled={busy || description.trim().length < 10}
            onPress={async () => {
              if (busy) return;
              setBusy(true);
              setError("");
              try {
                const r = await request(`/v1/messages/${id}/report`, "POST", {
                  category,
                  description,
                });
                setReceipt(r.id);
              } catch (e: any) {
                setError(e.message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Submitting…" : "Submit report"}
          </Action>
          <Action disabled={busy} onPress={() => setOpen(false)}>
            Cancel
          </Action>
        </>
      )}
    </View>
  );
}
export function MessageReports({
  request,
  id = "",
  administrator = false,
}: {
  request: Request;
  id?: string;
  administrator?: boolean;
}) {
  const choose = (value: string) =>
    router.replace(
      (administrator
        ? `/admin/message-reports${value ? `?report=${value}` : ""}`
        : `/message-reports${value ? `?id=${value}` : ""}`) as any,
    );
  const selected = id;
  const [filter, setFilter] = useState("attention"),
    [cursors, setCursors] = useState([""]),
    [page, setPage] = useState(0),
    [revision, setRevision] = useState(0),
    [listSnapshot, setListSnapshot] = useState<any>(null),
    [detailSnapshot, setDetailSnapshot] = useState<any>(null),
    [actionError, setActionError] = useState({ key: "", message: "" }),
    [busy, setBusy] = useState(false),
    [draft, setDraft] = useState({ key: "", action: "dismissed", note: "" });
  const base = administrator
    ? "/v1/admin/message-reports"
    : "/v1/message-reports";
  const path =
    base +
    "?" +
    new URLSearchParams({
      ...(administrator ? { status: filter } : {}),
      ...(cursors[page] ? { before: cursors[page] } : {}),
    });
  const listKey = `${path}:${revision}`,
    detailKey = `${base}/${selected}:${revision}`;
  const list = listSnapshot?.key === listKey ? listSnapshot : null;
  const evidence =
    selected && detailSnapshot?.key === detailKey ? detailSnapshot : null;
  const result = list?.data,
    detail = evidence?.data;
  const error =
    (actionError.key === detailKey ? actionError.message : "") ||
    list?.error ||
    evidence?.error ||
    "";
  const note = draft.key === detailKey ? draft.note : "",
    action = draft.key === detailKey ? draft.action : "dismissed";
  const setNote = (value: string) =>
    setDraft({ key: detailKey, action, note: value });
  const setAction = (value: string) =>
    setDraft({ key: detailKey, action: value, note });
  const setError = (message: string) =>
    setActionError({ key: detailKey, message });
  useEffect(() => {
    let live = true;
    request(path)
      .then((data) => {
        if (live) setListSnapshot({ key: listKey, data });
      })
      .catch((e) => {
        if (live) setListSnapshot({ key: listKey, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [path, listKey, request]);
  useEffect(() => {
    let live = true;
    if (selected)
      request(`${base}/${selected}`)
        .then((data) => {
          if (live) setDetailSnapshot({ key: detailKey, data });
        })
        .catch((e) => {
          if (live) setDetailSnapshot({ key: detailKey, error: e.message });
        });
    return () => {
      live = false;
    };
  }, [base, selected, detailKey, request]);
  return (
    <View style={style.box}>
      <Text style={style.title}>
        {administrator ? "Message report review" : "Your message reports"}
      </Text>
      <Text>
        {administrator
          ? "Review private evidence before recording an independent decision."
          : "Your reports and scoped moderation outcomes."}
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={style.error}>
          {error}
        </Text>
      )}
      {administrator && (
        <Action
          disabled={busy}
          onPress={() => {
            setFilter(filter === "attention" ? "all" : "attention");
            setCursors([""]);
            setPage(0);
          }}
        >
          Show{" "}
          {filter === "attention" ? "all reports" : "reports needing attention"}
        </Action>
      )}
      {detail && (
        <View style={style.box}>
          <Text style={style.title}>Report {detail.status}</Text>
          {!!detail.category && <Text>Reason: {detail.category}</Text>}
          {!!detail.description && <Text>{detail.description}</Text>}
          {!!detail.outcome && <Text>{detail.outcome}</Text>}
          {detail.evidence_cleared_at && (
            <Text>Personal report evidence cleared after account closure.</Text>
          )}
          {administrator && (
            <>
              <Text style={style.title}>Reported message</Text>
              <Text>
                {detail.message?.body || "Evidence no longer available."}
              </Text>
              {detail.reviews?.map((r: any) => (
                <View key={r.revision}>
                  <Text>{r.action}</Text>
                  <Text>{r.internal_note || "Review note cleared."}</Text>
                </View>
              ))}
              {["open", "reviewing"].includes(detail.status) && (
                <>
                  {(detail.status === "open"
                    ? ["reviewing", "dismissed", "removed"]
                    : ["dismissed", "removed"]
                  ).map((x) => (
                    <Action
                      key={x}
                      disabled={busy}
                      selected={action === x}
                      onPress={() => setAction(x)}
                    >
                      {x === "reviewing"
                        ? "Start review"
                        : x === "removed"
                          ? "Remove message"
                          : "Complete without removal"}
                    </Action>
                  ))}
                  <TextInput
                    accessibilityLabel="Private review reason"
                    placeholder="Private review reason"
                    value={note}
                    onChangeText={setNote}
                    editable={!busy}
                    multiline
                    maxLength={2000}
                    style={style.input}
                  />
                  <Text>
                    Parties receive a generic outcome. Your reason stays
                    private.
                  </Text>
                  <Action
                    disabled={busy || note.trim().length < 10}
                    onPress={async () => {
                      if (busy) return;
                      setBusy(true);
                      setError("");
                      try {
                        await request(`${base}/${detail.id}/review`, "POST", {
                          revision: detail.revision,
                          action,
                          internal_note: note,
                        });
                        setRevision((x) => x + 1);
                      } catch (e: any) {
                        setError(e.message);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {busy ? "Saving…" : "Save decision"}
                  </Action>
                </>
              )}
            </>
          )}
          <Action disabled={busy} onPress={() => choose("")}>
            Close detail
          </Action>
        </View>
      )}
      {!result ? (
        error ? null : (
          <Text>Loading reports…</Text>
        )
      ) : (
        <>
          {result.items.map((r: any) => (
            <Action key={r.id} disabled={busy} onPress={() => choose(r.id)}>
              {r.category || "Message moderation"} · {r.status}
            </Action>
          ))}
          {!result.items.length && <Text>No reports in this view.</Text>}
          <Action
            disabled={busy || page === 0}
            onPress={() => setPage((x) => x - 1)}
          >
            Previous
          </Action>
          <Action
            disabled={busy || !result.next_cursor}
            onPress={() => {
              setCursors([...cursors.slice(0, page + 1), result.next_cursor]);
              setPage((x) => x + 1);
            }}
          >
            Next
          </Action>
          <Action disabled={busy} onPress={() => setRevision((x) => x + 1)}>
            Refresh
          </Action>
        </>
      )}
    </View>
  );
}
