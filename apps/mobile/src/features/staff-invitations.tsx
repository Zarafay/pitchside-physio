import { useRef, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { router } from "expo-router";
import { randomUUID } from "expo-crypto";
import {
  useStaffInvitations,
  useStaffInvitationResource,
  invitationStates,
  invitationTime,
  type InvitationRequest,
} from "@pitchside/contracts/use-staff-invitations";
import { staffPermissions } from "@pitchside/contracts/use-staff-access";
export function StaffInvitationsScreen({
  request,
  administrator = false,
  onAccepted,
}: {
  request: InvitationRequest;
  administrator?: boolean;
  onAccepted?: () => Promise<void>;
}) {
  const v = useStaffInvitations(request, administrator),
    [compose, setCompose] = useState(false),
    [email, setEmail] = useState(""),
    [permissions, setPermissions] = useState<string[]>([]),
    [reason, setReason] = useState(""),
    [selected, setSelected] = useState<any>(null),
    [historyPage, setHistoryPage] = useState(1),
    [decision, setDecision] = useState<{ item: any; action: string } | null>(
      null,
    ),
    [decisionReason, setDecisionReason] = useState("");
  const retry = useRef<{ key: string; id: string } | null>(null);
  const history = useStaffInvitationResource(
    request,
    administrator && selected
      ? `${v.base}/${selected.id}/history?page=${historyPage}`
      : null,
    v.version,
  );
  const button = (title: string, run: () => void, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: v.busy || disabled }}
      disabled={v.busy || disabled}
      onPress={run}
      style={[s.button, (v.busy || disabled) && s.disabled]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
  const input = (
    title: string,
    value: string,
    set: (v: string) => void,
    max: number,
    multiline = false,
  ) => (
    <View style={s.stack}>
      <Text style={s.label}>{title}</Text>
      <TextInput
        accessibilityLabel={title}
        value={value}
        onChangeText={set}
        maxLength={max}
        editable={!v.busy}
        autoCapitalize="none"
        autoCorrect={false}
        multiline={multiline}
        keyboardType={title === "Email address" ? "email-address" : "default"}
        style={s.input}
      />
    </View>
  );
  async function create() {
    const body = {
        email: email.trim().toLowerCase(),
        permissions: [...permissions].sort(),
        reason: reason.trim(),
      },
      key = JSON.stringify(body);
    if (retry.current?.key !== key) retry.current = { key, id: randomUUID() };
    if (
      await v.mutate(
        v.base,
        { ...body, request_id: retry.current.id },
        "Invitation created. Email delivery is queued.",
      )
    ) {
      setCompose(false);
      setEmail("");
      setPermissions([]);
      setReason("");
      retry.current = null;
    }
  }
  async function respond() {
    if (!decision) return;
    const { item, action } = decision;
    if (
      await v.mutate(
        `${v.base}/${item.id}/${action}`,
        {
          revision: item.revision,
          ...(administrator ? { reason: decisionReason.trim() } : {}),
        },
        action === "accepted"
          ? "Invitation accepted. Open your staff workspace to complete authenticator verification."
          : `Invitation ${action}.`,
      )
    ) {
      setDecision(null);
      setDecisionReason("");
      if (action === "accepted") {
        try {
          await onAccepted?.();
        } catch {
          /* The account link lets the recipient refresh safely. */
        }
      }
    }
  }
  const pagination = (data: any, change: (p: number) => void) =>
    data && (
      <View style={s.stack}>
        <Text style={s.body}>
          Page {data.page} of{" "}
          {Math.max(1, Math.ceil(data.total / data.page_size))} · {data.total}{" "}
          records
        </Text>
        <View style={s.row}>
          {button("Previous", () => change(data.page - 1), data.page <= 1)}
          {button(
            "Next",
            () => change(data.page + 1),
            data.page * data.page_size >= data.total,
          )}
        </View>
      </View>
    );
  if (decision)
    return (
      <View style={s.card}>
        <Text accessibilityRole="header" style={s.title}>
          {
            (
              {
                accepted: "Accept staff access",
                declined: "Decline invitation",
                resent: "Resend invitation",
                revoked: "Revoke invitation",
              } as Record<string, string>
            )[decision.action]
          }
        </Text>
        <Text style={s.label}>
          {administrator ? decision.item.email : decision.item.inviter_name}
        </Text>
        {decision.item.permissions.map((key: string) => {
          const p = staffPermissions.find((x) => x.key === key);
          return (
            <View key={key} style={s.stack}>
              <Text style={s.label}>{p?.title}</Text>
              <Text style={s.body}>{p?.description}</Text>
            </View>
          );
        })}
        {administrator ? (
          input("Reason", decisionReason, setDecisionReason, 2000, true)
        ) : (
          <Text style={s.body}>
            {decision.action === "accepted"
              ? "These department permissions will be added to your account. Authenticator verification is required before staff work."
              : "This closes the invitation without granting access."}
          </Text>
        )}
        {!!v.error && <Text accessibilityRole="alert">{v.error}</Text>}
        {button(
          "Confirm " +
            (
              {
                accepted: "acceptance",
                declined: "decline",
                resent: "resend",
                revoked: "revoke",
              } as Record<string, string>
            )[decision.action],
          () => void respond(),
          administrator && decisionReason.trim().length < 10,
        )}
        {button("Cancel", () => setDecision(null))}
      </View>
    );
  if (selected && administrator)
    return (
      <View style={s.card}>
        <Text accessibilityRole="header" style={s.title}>
          Invitation history
        </Text>
        <Text style={s.body}>{selected.email}</Text>
        {button("Back to invitations", () => setSelected(null))}
        {!!history.error && (
          <Text accessibilityRole="alert">{history.error}</Text>
        )}
        {!history.data && !history.error && <Text>Loading history…</Text>}
        {history.data?.items.map((h: any) => (
          <View key={h.id} style={s.history}>
            <Text style={s.label}>
              {h.action} · Revision {h.revision}
            </Text>
            <Text style={s.body}>
              {h.actor_name || "System"} · {invitationTime(h.created_at)}{" "}
              Ireland
            </Text>
            {!!h.reason && <Text style={s.body}>{h.reason}</Text>}
          </View>
        ))}
        {pagination(history.data, setHistoryPage)}
      </View>
    );
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        {administrator ? "Staff invitations" : "Your staff invitations"}
      </Text>
      <Text style={s.body}>
        {administrator
          ? "Invite a department member and track their response."
          : "Review your permissions before accepting. Staff work requires authenticator verification."}
      </Text>
      {!!v.error && <Text accessibilityRole="alert">{v.error}</Text>}
      {!!v.notice && <Text accessibilityRole="alert">{v.notice}</Text>}
      {administrator
        ? button(compose ? "Close form" : "Invite staff", () =>
            setCompose(!compose),
          )
        : button("Account security", () => router.push("/profile/settings"))}
      {compose && administrator && (
        <View style={s.card}>
          <Text style={s.label}>Invite a team member</Text>
          {input("Email address", email, setEmail, 254)}
          {staffPermissions.map((p) => (
            <Pressable
              key={p.key}
              accessibilityRole="checkbox"
              accessibilityLabel={p.title}
              accessibilityState={{
                checked: permissions.includes(p.key),
                disabled: v.busy,
              }}
              disabled={v.busy}
              onPress={() =>
                setPermissions(
                  permissions.includes(p.key)
                    ? permissions.filter((x) => x !== p.key)
                    : [...permissions, p.key],
                )
              }
              style={[s.permission, permissions.includes(p.key) && s.selected]}
            >
              <Text style={s.label}>
                {permissions.includes(p.key) ? "✓ " : ""}
                {p.title}
              </Text>
              <Text style={s.body}>{p.description}</Text>
            </Pressable>
          ))}
          {input("Reason for access", reason, setReason, 2000, true)}
          <Text style={s.body}>
            Expires in 7 days. Selected departments only; access starts after
            email verification and acceptance.
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={
              v.busy ||
              !email.trim() ||
              !permissions.length ||
              reason.trim().length < 10
            }
            accessibilityState={{
              disabled:
                v.busy ||
                !email.trim() ||
                !permissions.length ||
                reason.trim().length < 10,
            }}
            onPress={() => void create()}
            style={[
              s.button,
              (v.busy ||
                !email.trim() ||
                !permissions.length ||
                reason.trim().length < 10) &&
                s.disabled,
            ]}
          >
            <Text style={s.buttonText}>Send invitation</Text>
          </Pressable>
        </View>
      )}
      {administrator && (
        <View style={s.row}>
          {invitationStates.map((state) => (
            <Pressable
              key={state}
              accessibilityRole="button"
              accessibilityState={{
                selected: v.state === state,
                disabled: v.busy,
              }}
              disabled={v.busy}
              onPress={() => v.setState(state)}
              style={[s.chip, v.state === state && s.selected]}
            >
              <Text style={s.label}>
                {state[0].toUpperCase() + state.slice(1)}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      {button("Refresh invitations", v.reload)}
      {!v.data && !v.error && <Text>Loading invitations…</Text>}
      {v.data?.items.length === 0 && (
        <View style={s.card}>
          <Text style={s.label}>No invitations here</Text>
          <Text style={s.body}>
            {administrator
              ? "Invite someone when you are ready to add a department member."
              : "Invitations sent to your verified email will appear here."}
          </Text>
        </View>
      )}
      {v.data?.items.map((item: any) => {
        const state = item.effective_status || item.status;
        return (
          <View key={item.id} style={s.card}>
            <Text style={s.label}>
              {administrator ? item.email : `Invited by ${item.inviter_name}`}
            </Text>
            <Text style={s.body}>{item.permissions.join(" · ")}</Text>
            <Text style={s.status}>{state}</Text>
            <Text style={s.body}>
              Expires {invitationTime(item.expires_at)} · Ireland
            </Text>
            {administrator ? (
              <>
                {button("History", () => {
                  setSelected(item);
                  setHistoryPage(1);
                })}
                {["pending", "expired"].includes(state) &&
                  button("Resend", () => {
                    setDecision({ item, action: "resent" });
                    setDecisionReason("");
                  })}
                {item.status === "pending" &&
                  button("Revoke", () => {
                    setDecision({ item, action: "revoked" });
                    setDecisionReason("");
                  })}
              </>
            ) : state === "pending" ? (
              <>
                {button("Review & accept", () =>
                  setDecision({ item, action: "accepted" }),
                )}
                {button("Decline", () =>
                  setDecision({ item, action: "declined" }),
                )}
              </>
            ) : state === "accepted" ? (
              button("Open staff workspace", () =>
                router.push("/profile/workspace"),
              )
            ) : null}
          </View>
        );
      })}
      {pagination(v.data, v.setPage)}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 12 },
  card: {
    padding: 20,
    gap: 14,
    borderRadius: 16,
    backgroundColor: "white",
    borderWidth: 1,
    borderColor: "#E0E6DE",
  },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  title: { fontSize: 25, fontWeight: "800", color: "#15211D" },
  label: { fontSize: 15, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#526059" },
  button: { padding: 14, borderRadius: 10, backgroundColor: "#EAF0E3" },
  buttonText: {
    fontSize: 14,
    fontWeight: "700",
    color: "#15211D",
    textAlign: "center",
  },
  disabled: { opacity: 0.4 },
  input: {
    padding: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: "#D6DED3",
    backgroundColor: "white",
    fontSize: 16,
  },
  permission: {
    padding: 14,
    gap: 6,
    borderWidth: 1,
    borderColor: "#D6DED3",
    borderRadius: 10,
  },
  selected: { backgroundColor: "#DFEDC7", borderColor: "#2E6B52" },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: "#D6DED3",
    borderRadius: 20,
  },
  status: {
    alignSelf: "flex-start",
    padding: 8,
    borderRadius: 8,
    backgroundColor: "#EDF1E9",
    fontSize: 13,
    fontWeight: "700",
    color: "#244D3B",
  },
  history: {
    gap: 8,
    borderBottomWidth: 1,
    borderColor: "#E0E6DE",
    paddingVertical: 12,
  },
});
