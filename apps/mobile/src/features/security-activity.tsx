import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useSecurityActivity,
  securityActivityLabels,
} from "@pitchside/contracts/use-security-activity";
import { sessionTime } from "@pitchside/contracts/use-account-sessions";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export function SecurityActivity({ request }: { request: Request }) {
  const s = useSecurityActivity(request);
  const button = (title: string, onPress: () => void) => (
    <Pressable
      key={title}
      accessibilityRole="button"
      accessibilityState={{ disabled: s.busy }}
      disabled={s.busy}
      onPress={onPress}
      style={[styles.button, s.busy && { opacity: 0.5 }]}
    >
      <Text style={styles.buttonText}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={styles.card}>
      <Text accessibilityRole="header" style={styles.title}>
        Account activity alerts
      </Text>
      <Text style={styles.copy}>
        These alerts follow repeated unsuccessful password checks and then a
        valid password check. Mistyped passwords can cause this; an alert does
        not prove someone accessed your account.
      </Text>
      {!!s.error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {s.error}
        </Text>
      )}
      {button("Refresh activity", s.refresh)}
      {!s.page && !s.error && (
        <Text style={styles.copy}>Loading account activity…</Text>
      )}
      {s.page?.items.length === 0 && (
        <Text style={styles.copy}>No account activity alerts to review.</Text>
      )}
      {s.page?.items.map((item) => (
        <View key={item.id} style={styles.row}>
          <Text style={styles.label}>
            {securityActivityLabels[item.status]}
          </Text>
          <Text style={styles.copy}>
            Alert: {sessionTime(item.created_at)} (Ireland)
          </Text>
          {!!item.public_note && (
            <>
              <Text style={styles.label}>Administrator response</Text>
              <Text style={styles.copy}>{item.public_note}</Text>
              <Text style={styles.copy}>
                Review closure does not certify account security. Contact
                support if you still need help.
              </Text>
            </>
          )}
          {item.status === "unreviewed" &&
            button("I recognise this activity", () =>
              s.select(item, "recognise"),
            )}
          {["unreviewed", "recognised"].includes(item.status) &&
            button("I don’t recognise this", () => s.select(item, "report"))}
          {s.selected && s.selected.item.id === item.id && (
            <View style={styles.confirm}>
              <Text style={styles.label}>
                {s.selected.action === "report"
                  ? "Report this activity?"
                  : "Mark this activity as recognised?"}
              </Text>
              <Text style={styles.copy}>
                Alert: {sessionTime(s.selected.item.created_at)} (Ireland)
              </Text>
              <Text style={styles.copy}>
                {s.selected.action === "report"
                  ? "An administrator will review your report. This does not end sign-ins or reset your password. Review your sign-ins below and reset your password if needed."
                  : "This records your response. You can report this alert later if you change your mind."}
              </Text>
              {button(
                s.busy
                  ? "Saving…"
                  : s.selected.action === "report"
                    ? "Send activity report"
                    : "Confirm recognised activity",
                () => void s.confirm(),
              )}
              {button("Cancel response", s.cancel)}
            </View>
          )}
        </View>
      ))}
      {!!s.page?.previous_cursor &&
        button("Newer alerts", () =>
          s.navigate("before", s.page!.previous_cursor!),
        )}
      {!!s.page?.next_cursor &&
        button("Older alerts", () => s.navigate("after", s.page!.next_cursor!))}
    </View>
  );
}
const styles = StyleSheet.create({
  card: {
    backgroundColor: "white",
    borderRadius: 18,
    padding: 20,
    gap: 14,
    marginVertical: 12,
    borderWidth: 1,
    borderColor: "#E2E7DF",
  },
  title: { fontSize: 22, fontWeight: "800", color: "#15211D" },
  copy: { fontSize: 14, lineHeight: 22, color: "#536359" },
  label: { fontSize: 15, fontWeight: "700", color: "#15211D" },
  error: { fontSize: 14, lineHeight: 22, color: "#9B2929" },
  row: {
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderColor: "#E2E7DF",
    gap: 8,
  },
  button: {
    minHeight: 46,
    justifyContent: "center",
    alignItems: "center",
    borderRadius: 10,
    padding: 12,
    backgroundColor: "#EEF2E8",
  },
  buttonText: {
    fontSize: 14,
    fontWeight: "700",
    color: "#173D2C",
    textAlign: "center",
  },
  confirm: {
    padding: 14,
    borderRadius: 12,
    backgroundColor: "#F4F6EF",
    gap: 12,
  },
});
