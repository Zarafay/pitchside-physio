import { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function OwnershipHandover({
  org,
  request,
  refresh,
}: {
  org: any;
  request: Request;
  refresh: () => Promise<any>;
}) {
  const [target, setTarget] = useState(""),
    [password, setPassword] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function act(suffix: string, body: any) {
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/organisations/${org.id}/ownership${suffix}`,
        "POST",
        body,
      );
      await refresh();
      setTarget("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
      setPassword("");
    }
  }
  const button = (label: string, fn: () => void, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy || disabled}
      onPress={fn}
      style={[s.button, (busy || disabled) && { opacity: 0.5 }]}
    >
      <Text style={s.buttonText}>{label}</Text>
    </Pressable>
  );
  const secret = (label: string) => (
    <View style={{ gap: 6 }}>
      <Text>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        secureTextEntry
        autoComplete="current-password"
        autoCapitalize="none"
        autoCorrect={false}
        value={password}
        editable={!busy}
        onChangeText={setPassword}
        style={s.input}
      />
    </View>
  );
  return (
    <View style={s.card}>
      <Text style={s.heading}>Club ownership handover</Text>
      <Text style={s.body}>
        The owner proposes a handover to a teammate, who must accept. Both
        parties confirm their password. The outgoing owner stays a manager.
        Existing payer and job-completion assignments stay unchanged.
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: "#973f2d" }}>
          {error}
        </Text>
      )}
      {org.role === "owner" &&
        !org.ownership_requests?.some((r: any) => r.status === "pending") && (
          <>
            <Text>New club owner</Text>
            {org.members
              .filter((m: any) => m.role !== "owner")
              .map((m: any) => (
                <Pressable
                  key={m.user_id}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: target === m.user_id }}
                  disabled={busy}
                  onPress={() => setTarget(m.user_id)}
                  style={s.input}
                >
                  <Text>
                    {m.full_name} · {m.role}
                    {target === m.user_id ? " ✓" : ""}
                  </Text>
                </Pressable>
              ))}
            {secret("Confirm your password")}
            <Text style={s.body}>
              The request expires after 24 hours. You can cancel before
              acceptance.
            </Text>
            {button(
              "Request ownership handover",
              () => void act("", { target_id: target, password }),
              !target || !password,
            )}
          </>
        )}
      {org.ownership_requests?.map((r: any) => (
        <View key={r.id} style={s.item}>
          <Text style={{ fontWeight: "600" }}>
            {r.proposer_name} → {r.target_name}
          </Text>
          <Text>Status: {r.status}</Text>
          <Text>
            Expires{" "}
            {new Date(r.expires_at).toLocaleString("en-IE", {
              timeZone: "Europe/Dublin",
            })}{" "}
            (Ireland)
          </Text>
          {r.status === "pending" && r.is_target && (
            <>
              {!r.can_accept && (
                <Text>
                  This request is no longer actionable. Refresh to see its
                  updated status.
                </Text>
              )}
              {r.can_accept && secret("Confirm your password to accept")}
              {button(
                "Accept club ownership",
                () => void act(`/${r.id}/accept`, { password }),
                !r.can_accept || !password,
              )}
              {button(
                "Decline handover",
                () => void act(`/${r.id}/decline`, {}),
              )}
            </>
          )}
          {r.can_cancel &&
            button("Cancel handover", () => void act(`/${r.id}/cancel`, {}))}
        </View>
      ))}
      {org.role !== "owner" && !org.ownership_requests?.length && (
        <Text>No ownership handovers for you.</Text>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  card: { gap: 14, paddingTop: 18 },
  heading: { fontSize: 20, fontWeight: "700", color: "#193d30" },
  body: { fontSize: 15, lineHeight: 22, color: "#29493e" },
  input: {
    borderWidth: 1,
    borderColor: "#d7e2d6",
    borderRadius: 10,
    padding: 13,
    fontSize: 16,
  },
  button: {
    backgroundColor: "#15211D",
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
  },
  buttonText: { color: "#fff", fontWeight: "700" },
  item: {
    borderTopWidth: 1,
    borderTopColor: "#d7e2d6",
    paddingTop: 16,
    gap: 12,
  },
});
