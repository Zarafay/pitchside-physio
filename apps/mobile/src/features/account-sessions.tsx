import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import {
  useAccountSessions,
  sessionTime,
} from "@pitchside/contracts/use-account-sessions";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export function AccountSessions({ request }: { request: Request }) {
  const s = useAccountSessions(request);
  const button = (
    label: string,
    action: () => void,
    primary = false,
    disabled = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: s.busy || disabled }}
      disabled={s.busy || disabled}
      onPress={action}
      style={[
        styles.button,
        primary && styles.primary,
        (s.busy || disabled) && { opacity: 0.5 },
      ]}
    >
      <Text style={[styles.buttonText, primary && { color: "white" }]}>
        {label}
      </Text>
    </Pressable>
  );
  return (
    <View style={styles.card}>
      <Text style={styles.title}>Your sign-ins</Text>
      <Text style={styles.copy}>
        Review active sign-ins across the app and website. Times are shown in
        Ireland time. A browser or app can have more than one sign-in.
      </Text>
      {!!s.error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {s.error}
        </Text>
      )}
      {!!s.message && (
        <Text accessibilityLiveRegion="polite" style={styles.copy}>
          {s.message}
        </Text>
      )}
      {button("Refresh sign-ins", () => void s.refresh())}
      {!s.data ? (
        <Text style={styles.copy}>Loading sign-ins…</Text>
      ) : (
        s.data.sessions.map((item) => (
          <View key={item.id} style={styles.row}>
            <Text style={styles.label}>
              {item.current_session ? "This sign-in" : "Other sign-in"}
            </Text>
            <Text style={styles.copy}>
              Started {sessionTime(item.started_at)}
              {`\n`}
              {item.refreshed_at
                ? `Last refreshed ${sessionTime(item.refreshed_at)}`
                : "Not refreshed yet"}
            </Text>
            {!item.current_session &&
              button(
                `End sign-in started ${sessionTime(item.started_at)}`,
                () => s.select(item),
              )}
          </View>
        ))
      )}
      {s.data?.has_more && (
        <Text style={styles.copy}>
          Showing the latest 100 sign-ins. Refresh after ending these to see
          older entries.
        </Text>
      )}
      {s.selected && (
        <View style={styles.confirm}>
          <Text style={styles.label}>End this other sign-in?</Text>
          <Text style={styles.copy}>
            Started {sessionTime(s.selected.started_at)}. This ends its access
            to Pitchside. Your current sign-in stays active.
          </Text>
          <Text style={styles.label}>Confirm your password</Text>
          <TextInput
            accessibilityLabel="Password to end sign-in"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="password"
            value={s.password}
            onChangeText={s.setPassword}
            editable={!s.busy}
            maxLength={200}
            style={styles.input}
          />
          {button(
            s.busy ? "Working…" : "Confirm and end sign-in",
            () => void s.revoke(),
            true,
            !s.password,
          )}
          {button("Cancel", () => s.select(null))}
        </View>
      )}
      <Text style={styles.copy}>
        Don’t recognise a sign-in? End it, then reset your password and contact
        support. A refresh time is not a record of every action.
      </Text>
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
  primary: { backgroundColor: "#173D2C" },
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
  input: {
    borderWidth: 1,
    borderColor: "#B9C5B6",
    borderRadius: 10,
    padding: 12,
    minHeight: 48,
    backgroundColor: "white",
    color: "#15211D",
  },
});
