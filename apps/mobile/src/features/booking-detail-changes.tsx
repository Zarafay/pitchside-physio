import { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { randomUUID } from "expo-crypto";
import {
  bookingDetailFields,
  bookingSports,
  changedBookingFields,
  detailText,
} from "@pitchside/contracts/booking-details";
import { useBookingDetails } from "@pitchside/contracts/use-booking-details";
const when = (d: string) =>
  new Date(d).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function BookingDetailChanges({
  booking,
  request,
  reload,
}: {
  booking: any;
  request: (path: string, method?: string, data?: any) => Promise<any>;
  reload: () => void | Promise<void>;
}) {
  const view = booking.detail_changes,
    v = useBookingDetails({
      id: booking.id,
      view,
      request,
      reload,
      makeId: randomUUID,
    });
  const [expanded, setExpanded] = useState<string | null>(null);
  const button = (
    label: string,
    run: () => void,
    secondary = false,
    disabled = v.busy || !!v.pending,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={run}
      style={[s.button, secondary && s.secondary, disabled && s.disabled]}
    >
      <Text style={[s.buttonText, secondary && s.secondaryText]}>{label}</Text>
    </Pressable>
  );
  if (!view) return null;
  return (
    <View style={s.card}>
      <Text accessibilityRole="header" style={s.heading}>
        Agree booking details
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: expanded === "current" }}
        onPress={() => setExpanded(expanded === "current" ? null : "current")}
        style={s.summary}
      >
        <Text style={s.label}>
          Current agreed details {expanded === "current" ? "−" : "+"}
        </Text>
      </Pressable>
      {expanded === "current" && (
        <View style={s.stack}>
          {bookingDetailFields.map((f) => (
            <View key={f.key} style={s.comparison}>
              <Text style={s.label}>{f.label}</Text>
              <Text style={s.body}>
                {detailText(view.current[f.key]) || "Not specified"}
              </Text>
            </View>
          ))}
        </View>
      )}
      <Text style={s.body}>
        Propose a venue, contact or cover-instruction change. Both booking
        parties must agree. Fees stay the same; use “Agree a new time” for
        schedule changes.
      </Text>
      {!!v.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {v.error}
        </Text>
      )}
      {!!v.success && (
        <Text accessibilityRole="status" style={s.body}>
          {v.success}
        </Text>
      )}
      {v.pending && !v.busy && (
        <>
          <Text style={s.body}>
            The result is unconfirmed. Retry sends the same request.
          </Text>
          {button("Retry same request", v.retry, false, false)}
        </>
      )}
      {!v.editing &&
        view.can_propose &&
        !v.pending &&
        button("Propose a detail change", v.edit)}
      {button("Refresh booking details", () => void v.refresh(), true, v.busy)}
      {v.editing && (
        <View style={s.stack}>
          <Text style={s.title}>Proposed arrangements</Text>
          {bookingDetailFields.map((f) => (
            <View key={f.key} style={s.stack}>
              <Text style={s.label}>{f.label}</Text>
              {f.key === "sport" ? (
                <View style={s.chips}>
                  {bookingSports.map((sport) => (
                    <Pressable
                      key={sport}
                      accessibilityRole="radio"
                      accessibilityLabel={sport}
                      accessibilityState={{
                        checked: v.draft.sport === sport,
                        disabled: v.busy || !!v.pending,
                      }}
                      disabled={v.busy || !!v.pending}
                      onPress={() => v.setField("sport", sport)}
                      style={[s.chip, v.draft.sport === sport && s.selected]}
                    >
                      <Text>{sport}</Text>
                    </Pressable>
                  ))}
                </View>
              ) : (
                <TextInput
                  accessibilityLabel={f.label}
                  editable={!v.busy && !v.pending}
                  value={v.draft[f.key]}
                  onChangeText={(text) => v.setField(f.key, text)}
                  maxLength={f.max}
                  multiline={["description", "duties"].includes(f.key)}
                  style={[
                    s.input,
                    ["description", "duties"].includes(f.key) && s.multiline,
                  ]}
                />
              )}
            </View>
          ))}
          <Text style={s.body}>
            Until the other party accepts, follow the current booking details.
          </Text>
          {button(v.busy ? "Sending…" : "Send details proposal", v.submit)}
          {button("Cancel editing", v.cancel, true)}
        </View>
      )}
      {view.history.map((r: any) => {
        const open = r.status === "pending" || expanded === r.id;
        return (
          <View key={r.id} style={s.history}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: open }}
              onPress={() => setExpanded(expanded === r.id ? null : r.id)}
              style={s.summary}
            >
              <Text style={s.title}>Details proposal · {r.status}</Text>
              <Text style={s.body}>{when(r.created_at)}</Text>
            </Pressable>
            {open && (
              <View style={s.stack}>
                <Text style={s.body}>
                  {r.proposed_by_you
                    ? "Proposed by you."
                    : "Proposed by the other booking party."}{" "}
                  {r.status === "pending"
                    ? `Respond by ${when(r.expires_at)} (Ireland).`
                    : "Historical comparison; the booking above shows current arrangements."}
                </Text>
                {changedBookingFields(r.original, r.proposed).map((f) => (
                  <View key={f.key} style={s.comparison}>
                    <Text style={s.label}>{f.label}</Text>
                    <Text style={s.body}>
                      Before: {detailText(r.original[f.key]) || "Not specified"}
                    </Text>
                    <Text style={s.after}>
                      Proposed:{" "}
                      {detailText(r.proposed[f.key]) || "Not specified"}
                    </Text>
                  </View>
                ))}
                {r.can_respond && (
                  <>
                    {button("Accept proposed details", () =>
                      v.respond(r.id, "accept"),
                    )}
                    {button(
                      "Decline details proposal",
                      () => v.respond(r.id, "decline"),
                      true,
                    )}
                  </>
                )}
                {r.can_withdraw &&
                  button(
                    "Withdraw details proposal",
                    () => v.respond(r.id, "withdraw"),
                    true,
                  )}
              </View>
            )}
          </View>
        );
      })}
    </View>
  );
}
const s = StyleSheet.create({
  card: {
    padding: 20,
    borderRadius: 18,
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#E1E7DD",
    gap: 14,
    marginBottom: 18,
  },
  heading: { fontSize: 22, fontWeight: "800", color: "#15211D" },
  title: { fontSize: 16, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#58675D" },
  label: { fontSize: 14, fontWeight: "700", color: "#243D2D" },
  stack: { gap: 12 },
  button: {
    minHeight: 48,
    padding: 13,
    borderRadius: 11,
    backgroundColor: "#173D2C",
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: {
    fontSize: 14,
    fontWeight: "700",
    color: "white",
    textAlign: "center",
  },
  secondary: { backgroundColor: "#EEF2E8" },
  secondaryText: { color: "#173D2C" },
  disabled: { opacity: 0.5 },
  error: { color: "#A52A2A", fontSize: 14, lineHeight: 22 },
  input: {
    minHeight: 48,
    borderWidth: 1,
    borderColor: "#CBD6C4",
    borderRadius: 10,
    padding: 12,
    fontSize: 15,
    color: "#15211D",
  },
  multiline: { minHeight: 110, textAlignVertical: "top" },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { padding: 12, borderRadius: 10, backgroundColor: "#F0F2EC" },
  selected: { backgroundColor: "#E1FA57" },
  history: {
    borderTopWidth: 1,
    borderColor: "#E1E7DD",
    paddingTop: 14,
    gap: 12,
  },
  summary: { minHeight: 48, gap: 5 },
  comparison: {
    padding: 12,
    borderRadius: 10,
    backgroundColor: "#F5F7F1",
    gap: 8,
  },
  after: { fontSize: 14, lineHeight: 22, color: "#173D2C", fontWeight: "600" },
});
