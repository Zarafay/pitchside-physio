import { useState } from "react";
import { router } from "expo-router";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import * as Crypto from "expo-crypto";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useTransfers,
  transferActions,
  transferActionLabel,
  transferDisplayLabel,
} from "@pitchside/contracts/use-transfers";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function Transfers({
  request,
  initialQuery = "",
}: {
  request: Request;
  initialQuery?: string;
}) {
  const r = useTransfers(
      request,
      Crypto.randomUUID,
      initialQuery ? "all" : "attention",
      initialQuery,
    ),
    [q, setQ] = useState(initialQuery),
    [candidate, setCandidate] = useState<Record<string, string>>({});
  const button = (label: string, run: () => void, disabled = false) => (
    <Pressable
      key={label}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={run}
      style={[s.button, disabled && { opacity: 0.4 }]}
    >
      <Text style={s.buttonText}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        Practitioner transfers
      </Text>
      <Text style={s.body}>
        Release the agreed fee after completion and financial checks. Provider
        acceptance funds the connected account; it does not confirm a bank
        payout.
      </Text>
      <Text style={s.body}>
        Local sandbox · Dispatch needs configured Stripe test transfers.
      </Text>
      <TextInput
        accessibilityLabel="Booking or practitioner"
        placeholder="Booking or practitioner"
        value={q}
        maxLength={160}
        onChangeText={setQ}
        style={s.input}
      />
      {button("Search transfers", () => r.search(q, r.filter), r.busy)}
      <View style={s.filters}>
        {adminQueueDefinitions.transfers.filters.map(([v, t]) =>
          button(t, () => r.search(q, v), r.busy || r.filter === v),
        )}
      </View>
      {button("Refresh transfers", r.refresh, r.busy)}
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
      {!r.data && !r.error && <Text>Loading transfers…</Text>}
      {!!r.data && (
        <Text style={s.body}>
          {r.data.total} matching bookings · {r.data.items.length} shown
        </Text>
      )}
      {r.data?.items.length === 0 && (
        <Text>No provider transfers in this view.</Text>
      )}
      {r.data?.items.map((a: any) => (
        <View key={a.id} style={s.card}>
          <Text style={s.heading}>{a.title}</Text>
          <Text style={s.body}>
            {a.full_name} · €{(a.fee / 100).toFixed(2)}
          </Text>
          <Text style={s.heading}>
            {transferDisplayLabel({ ...a, amount: a.fee })}
          </Text>
          <Text selectable style={s.body}>
            Booking: {a.id}
          </Text>
          {button("Open booking", () => router.push(`/bookings/${a.id}`))}
          {a.amount_reversed > 0 && (
            <Text style={s.body}>
              Reversed: €{(a.amount_reversed / 100).toFixed(2)} of €
              {(a.fee / 100).toFixed(2)}. Release is paused for review.
            </Text>
          )}
          {!!a.error && (
            <Text style={s.body}>
              Review reason: {a.error.replaceAll("_", " ")}
            </Text>
          )}
          {!!a.transfer_id && (
            <Text style={s.body}>
              {a.attempts}/6 provider attempts{"\n"}
              {a.amount_reversed > 0
                ? "Provider reversal recorded; no automatic replacement transfer."
                : a.status === "submitted"
                  ? "Provider acceptance verified; bank payout remains separate."
                  : a.first_sent_at
                    ? "Submission may have occurred; reconcile before further action."
                    : "No provider submission recorded."}
            </Text>
          )}
          {transferActions(a).includes("reconcile") && (
            <TextInput
              accessibilityLabel={`Provider transfer reference ${a.id}`}
              placeholder="tr_…"
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={128}
              value={candidate[a.id] || ""}
              onChangeText={(v) => setCandidate((p) => ({ ...p, [a.id]: v }))}
              style={s.input}
            />
          )}
          {transferActions(a).map((action) =>
            button(
              transferActionLabel[action],
              () => void r.act(a, action, candidate[a.id] || ""),
              r.busy ||
                (action === "reconcile" &&
                  !/^tr_[A-Za-z0-9_]+$/.test(candidate[a.id] || "")),
            ),
          )}
        </View>
      ))}
      {!!r.data?.reset_required && (
        <Text>Results changed. Refresh transfers.</Text>
      )}
      {button(
        "Previous transfers",
        () => r.page("before", r.data.previous_cursor),
        r.busy || !r.data?.previous_cursor,
      )}
      {button(
        "Next transfers",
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
