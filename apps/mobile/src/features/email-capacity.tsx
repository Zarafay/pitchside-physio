import { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { useEmailCapacity } from "@pitchside/contracts/use-email-capacity";
import {
  capacityStates,
  observerStates,
  capacityExplanation,
  capacityClasses,
} from "@pitchside/contracts/email-capacity-diagnostics";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import { supportDateTime } from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function EmailCapacity({ request }: { request: Request }) {
  const r = useEmailCapacity(request),
    [query, setQuery] = useState("");
  const button = (title: string, action: () => void, disabled = false) => (
    <Pressable
      key={title}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={action}
      style={[s.button, disabled && { opacity: 0.4 }]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        Email capacity
      </Text>
      <Text style={s.body}>
        Authentication, essential updates and opportunity alerts share the
        sending allowance. Read-only snapshots; refreshing never changes quota
        or sends an email.
      </Text>
      <TextInput
        accessibilityLabel="Search reference or region"
        placeholder="Reference or region"
        value={query}
        onChangeText={setQuery}
        maxLength={160}
        style={s.input}
      />
      {button("Search capacity", () => r.search(query, r.filter), r.loading)}
      <View style={s.filters}>
        {adminQueueDefinitions.email_capacity.filters.map(([v, t]) =>
          button(t, () => r.search(query, v), r.loading || r.filter === v),
        )}
      </View>
      {button("Refresh capacity", r.refresh, r.loading)}
      {!!r.error && (
        <Text accessibilityRole="alert" style={s.body}>
          {r.error}
        </Text>
      )}
      {r.loading && <Text>Loading capacity…</Text>}
      {r.data?.items.length === 0 && (
        <Text style={s.body}>
          No sending policies in this view. Local mail uses Mailpit; an empty
          list does not verify production capacity.
        </Text>
      )}
      {r.data && (
        <Text style={s.body}>
          {r.data.total} matching policies · {r.data.items.length} shown
        </Text>
      )}
      {r.data?.items.map((x: any) => (
        <View key={x.id} style={s.card}>
          <Text style={s.heading}>
            {x.region} · {capacityStates[x.availability] || "Unknown state"}
          </Text>
          <Text style={s.body}>{capacityExplanation(x)}</Text>
          <Text style={s.body}>
            Observer: {observerStates[x.observer_state] || "Unknown state"}
          </Text>
          <Text style={s.body}>
            Last successful check:{" "}
            {x.last_success_at
              ? supportDateTime(x.last_success_at)
              : "Not yet observed"}
            {"\n"}Data expires: {supportDateTime(x.valid_until)}
          </Text>
          <Text style={s.body}>
            Effective limits: {x.effective_rate}/second · {x.effective_daily}/24
            hours
          </Text>
          <Text style={s.body}>
            Local charges: {x.local_daily} · Provider-reported usage:{" "}
            {x.provider_daily}. Conservative accounting may count the same send
            twice.
          </Text>
          {capacityClasses.map(([k, t]) => (
            <View key={k} style={s.capacity}>
              <Text style={s.heading}>{t}</Text>
              <Text style={s.body}>
                {x[k + "_daily_remaining"]} daily · {x[k + "_rate_remaining"]}{" "}
                current rate headroom
              </Text>
            </View>
          ))}
          <Text style={s.body}>
            Headroom is shared, not additive. It cannot authorize a send while
            this policy is blocked.
          </Text>
          <Text selectable style={s.body}>
            Reference: {x.id}
          </Text>
        </View>
      ))}
      {button(
        "Previous policies",
        () => r.page("before", r.data.previous_cursor),
        !r.data?.previous_cursor || r.loading,
      )}
      {button(
        "Next policies",
        () => r.page("after", r.data.next_cursor),
        !r.data?.next_cursor || r.loading,
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 14 },
  title: { fontSize: 28, fontWeight: "800", color: "#15211D" },
  heading: { fontSize: 18, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#53645A" },
  card: {
    padding: 18,
    borderRadius: 18,
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#DFE6DC",
    gap: 12,
  },
  capacity: {
    padding: 14,
    backgroundColor: "#F0F4E8",
    borderRadius: 12,
    gap: 6,
  },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: "#CBD7C8",
    borderRadius: 12,
    padding: 12,
    backgroundColor: "white",
    color: "#15211D",
  },
  button: {
    padding: 13,
    minHeight: 46,
    borderRadius: 12,
    backgroundColor: "#214C36",
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: { color: "white", fontSize: 13, fontWeight: "700" },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
