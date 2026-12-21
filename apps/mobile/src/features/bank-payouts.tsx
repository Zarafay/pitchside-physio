import { useState } from "react";
import { View, Text, Pressable, TextInput, StyleSheet } from "react-native";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useBankPayouts,
  bankPayoutLabel,
  bankPayoutAmount,
  bankPayoutDirection,
  bankPayoutGuidance,
  bankPayoutArrival,
  bankPayoutArrivalLabel,
} from "@pitchside/contracts/use-bank-payouts";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export function BankPayouts({
  request,
  administrator = false,
}: {
  request: Request;
  administrator?: boolean;
}) {
  const v = useBankPayouts(request, administrator),
    [q, setQ] = useState("");
  const button = (title: string, run: () => void, disabled = false) => (
    <Pressable
      key={title}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={run}
      style={[s.button, disabled && { opacity: 0.4 }]}
    >
      <Text style={s.label}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.heading}>
        Bank payouts
      </Text>
      <Text style={s.body}>
        Track bank payouts and debits reported by the payment provider. These
        are separate from an individual booking’s transfer.
      </Text>
      {administrator && (
        <>
          {button(
            v.scanMode ? "View bank payouts" : "Check payout discovery",
            v.toggleScans,
            v.busy,
          )}
          {v.scanMode && (
            <Text style={s.body}>
              Check for payouts whose callback was missed. A completed scan does
              not confirm bank arrival. Restarting only reads provider records.
            </Text>
          )}
          <TextInput
            accessibilityLabel="Practitioner or payout reference"
            placeholder="Practitioner or payout reference"
            value={q}
            maxLength={160}
            onChangeText={setQ}
            style={s.input}
          />
          {button("Search payouts", () => v.search(q, v.filter), v.busy)}
          <View style={s.filters}>
            {adminQueueDefinitions[
              v.scanMode ? "bank_payout_scans" : "bank_payouts"
            ].filters.map(([x, t]) =>
              button(t, () => v.search(q, x), v.busy || v.filter === x),
            )}
          </View>
        </>
      )}
      {button("Reload payouts", v.refresh, v.busy)}
      {!!v.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {v.error}
        </Text>
      )}
      {!!v.notice && <Text style={s.body}>{v.notice}</Text>}
      {!v.data && !v.error && <Text>Loading bank payouts…</Text>}
      {v.scanMode &&
        v.data?.items.map((b: any) => (
          <View key={b.id} style={s.card}>
            <Text style={s.label}>{b.full_name}</Text>
            <Text style={s.body}>
              {b.attempts >= 6
                ? "Discovery needs attention"
                : b.in_progress
                  ? "Scanning payout history"
                  : b.last_completed_at
                    ? "Latest scan completed"
                    : "First scan queued"}
            </Text>
            <Text style={s.body}>
              {b.pages} pages checked · {b.discovered} new payouts found in this
              scan
            </Text>
            {b.last_completed_at && (
              <Text style={s.body}>
                Last complete scan:{" "}
                {new Date(b.last_completed_at).toLocaleString("en-IE")}
              </Text>
            )}
            {b.error_code && (
              <Text style={s.body}>
                Provider discovery could not finish. Existing payouts remain
                available.
              </Text>
            )}
            {b.attempts >= 6 &&
              b.retry_count < 3 &&
              button("Restart discovery", () => void v.retry(b), v.busy)}
          </View>
        ))}
      {!v.scanMode &&
        v.data?.items.map((b: any) => (
          <View key={b.id} style={s.card}>
            <Text style={s.label}>{bankPayoutDirection(b, administrator)}</Text>
            <Text style={s.amount}>{bankPayoutAmount(b)}</Text>
            {administrator && <Text style={s.body}>{b.full_name}</Text>}
            <Text style={s.label}>{bankPayoutLabel(b)}</Text>
            <Text style={s.body}>
              {bankPayoutArrivalLabel(b)}: {bankPayoutArrival(b)}
            </Text>
            {b.checked_at && (
              <Text style={s.body}>
                Last checked: {new Date(b.checked_at).toLocaleString("en-IE")}
              </Text>
            )}
            {(b.amount < 0 ||
              b.status === "failed" ||
              b.status === "canceled") && (
              <Text style={s.body}>{bankPayoutGuidance(b)}</Text>
            )}
            {b.sync_error && (
              <Text style={s.body}>
                The latest provider check could not be completed. This is the
                last known status.
              </Text>
            )}
            {administrator &&
              b.sync_error &&
              b.sync_attempts >= 6 &&
              b.retry_count < 3 &&
              button("Retry status check", () => void v.retry(b), v.busy)}
          </View>
        ))}
      {v.data && !v.data.items.length && (
        <Text style={s.body}>
          No bank payouts match this view. A booking transfer alone does not
          confirm a bank payout.
        </Text>
      )}
      {v.data && (
        <View style={s.filters}>
          {button(
            "Previous payouts",
            () => v.page("before", v.data.previous_cursor),
            v.busy || !v.data.previous_cursor,
          )}
          {button(
            "Next payouts",
            () => v.page("after", v.data.next_cursor),
            v.busy || !v.data.next_cursor,
          )}
        </View>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 16, marginTop: 20 },
  heading: { fontSize: 26, fontWeight: "800", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#526059" },
  label: { fontSize: 14, fontWeight: "700", color: "#15211D" },
  amount: { fontSize: 28, fontWeight: "800", color: "#15211D" },
  card: { padding: 20, borderRadius: 16, backgroundColor: "white", gap: 12 },
  button: { padding: 14, borderRadius: 10, backgroundColor: "#EAF0E3" },
  input: {
    padding: 14,
    borderRadius: 10,
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#D6DED3",
  },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  error: { color: "#A22222", fontSize: 14 },
});
