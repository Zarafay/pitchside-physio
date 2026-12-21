import { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import * as Crypto from "expo-crypto";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useAuthEmailOperations,
  authEmailActions,
  authEmailActionLabels,
  authEmailExplanation,
} from "@pitchside/contracts/use-auth-email-operations";
import { supportDateTime } from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function AuthEmailOperations({ request }: { request: Request }) {
  const r = useAuthEmailOperations(request, Crypto.randomUUID),
    [query, setQuery] = useState(""),
    [notes, setNotes] = useState<Record<string, string>>({});
  const button = (title: string, fn: () => void, disabled = false) => (
    <Pressable
      key={title}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={fn}
      style={[s.button, disabled && { opacity: 0.4 }]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        Auth emails
      </Text>
      <Text style={s.body}>
        Review sign-in, verification and recovery emails. Checking a delayed
        group sooner preserves capacity, expiry and credential checks. Failed or
        uncertain emails cannot be resent here.
      </Text>
      <TextInput
        accessibilityLabel="Search job or delivery reference"
        placeholder="Job or delivery reference"
        value={query}
        onChangeText={setQuery}
        maxLength={160}
        style={s.input}
      />
      {button("Search emails", () => r.search(query, r.filter), r.busy)}
      <View style={s.filters}>
        {adminQueueDefinitions.auth_email.filters.map(([v, t]) =>
          button(t, () => r.search(query, v), r.busy || r.filter === v),
        )}
      </View>
      {button("Refresh emails", r.refresh, r.busy)}
      {!!r.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {r.error}
        </Text>
      )}
      {!!r.notice && (
        <Text accessibilityLiveRegion="polite" style={s.body}>
          {r.notice}
        </Text>
      )}
      {!r.data && !r.error && <Text>Loading Auth emails…</Text>}
      {r.data && (
        <Text style={s.body}>
          {r.data.total} matching records · {r.data.items.length} shown · oldest
          first
        </Text>
      )}
      {r.data?.items.length === 0 && (
        <Text style={s.body}>
          No Auth emails in this view. Change the filter or clear your search.
        </Text>
      )}
      {r.data?.items.map((row: any) => (
        <View key={row.id} style={s.card}>
          <Text style={s.heading}>
            {row.action.replaceAll("_", " ")} ·{" "}
            {row.feedback_status || row.status}
          </Text>
          <Text selectable style={s.body}>
            Delivery: {row.id}
          </Text>
          <Text style={s.body}>
            Created {supportDateTime(row.created_at)}
            {"\n"}Expires {supportDateTime(row.expires_at)}
          </Text>
          <Text style={s.body}>
            {row.attempts}/6 attempts · {row.expedite_count}/2 earlier group
            checks
          </Text>
          <Text style={s.body}>{authEmailExplanation(row)}</Text>
          <Text selectable style={s.body}>
            Transport: {row.provider} · Recipient {row.ordinal + 1}
            {"\n"}Group: {row.job_id}
          </Text>
          <Text style={s.body}>
            Next check {supportDateTime(row.next_attempt_at)}
          </Text>
          {authEmailActions(row).length > 0 && (
            <>
              <Text style={s.heading}>
                Review reason (no codes or personal details)
              </Text>
              <TextInput
                accessibilityLabel={`Review reason (no codes or personal details) ${row.id}`}
                multiline
                maxLength={1000}
                editable={!r.busy}
                value={notes[row.id] || ""}
                onChangeText={(text) =>
                  setNotes((n) => ({ ...n, [row.id]: text }))
                }
                style={[s.input, { minHeight: 100, textAlignVertical: "top" }]}
              />
              {authEmailActions(row).map((action) =>
                button(
                  authEmailActionLabels[action],
                  () => void r.act(row, action, notes[row.id]),
                  r.busy || (notes[row.id] || "").trim().length < 10,
                ),
              )}
            </>
          )}
        </View>
      ))}
      {!!r.data?.reset_required && (
        <Text>
          Results changed. Refresh emails to return to the first page.
        </Text>
      )}
      {button(
        "Previous emails",
        () => r.page("before", r.data.previous_cursor),
        r.busy || !r.data?.previous_cursor,
      )}
      {button(
        "Next emails",
        () => r.page("after", r.data.next_cursor),
        r.busy || !r.data?.next_cursor,
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 16 },
  title: { fontSize: 26, fontWeight: "800", color: "#15211D" },
  heading: { fontSize: 17, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#4B5A51" },
  error: { color: "#A12727" },
  card: {
    gap: 14,
    padding: 18,
    borderWidth: 1,
    borderColor: "#DCE3D9",
    borderRadius: 16,
    backgroundColor: "white",
  },
  input: {
    padding: 14,
    borderWidth: 1,
    borderColor: "#CFD8CF",
    borderRadius: 12,
    fontSize: 16,
    backgroundColor: "white",
    minHeight: 48,
  },
  button: {
    minHeight: 48,
    padding: 14,
    backgroundColor: "#173D2C",
    borderRadius: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  buttonText: { fontSize: 14, fontWeight: "700", color: "white" },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
