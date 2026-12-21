import { OwnershipHandover } from "./ownership-handover";
import { useSession } from "../components/session";
import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
const when = (v: string) =>
  new Date(v).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function OrganisationTeam({ request }: { request: Request }) {
  const { dataRevision } = useSession();
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [success, setSuccess] = useState(""),
    [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState("");
  const [name, setName] = useState(""),
    [county, setCounty] = useState("Dublin"),
    [email, setEmail] = useState(""),
    [role, setRole] = useState("manager");
  useEffect(() => {
    if (busy) return;
    let active = true;
    request("/v1/organisations")
      .then((d) => {
        if (active) setData(d);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request, dataRevision, busy]);
  async function act(url?: string, body?: any) {
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      if (url) {
        const result = await request(url, "POST", body);
        if (url === "/v1/organisations") {
          setSelected(result.id);
          setName("");
        }
      }
      setData(await request("/v1/organisations"));
      if (url) setSuccess("Team updated.");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const button = (
    title: string,
    fn: () => void,
    disabled = false,
    secondary = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy || disabled}
      onPress={fn}
      style={[
        s.button,
        secondary && s.secondary,
        (busy || disabled) && s.disabled,
      ]}
    >
      <Text style={[s.buttonText, secondary && s.secondaryText]}>{title}</Text>
    </Pressable>
  );
  const input = (
    title: string,
    value: string,
    set: (v: string) => void,
    emailField = false,
  ) => (
    <View style={s.stack}>
      <Text style={s.label}>{title}</Text>
      <TextInput
        accessibilityLabel={title}
        value={value}
        onChangeText={set}
        editable={!busy}
        autoCapitalize={emailField ? "none" : "sentences"}
        keyboardType={emailField ? "email-address" : "default"}
        maxLength={emailField ? 254 : 160}
        style={s.input}
      />
    </View>
  );
  return (
    <View style={s.stack}>
      <Text style={s.title}>Your club & team</Text>
      <Text style={s.body}>Share cover management with the right people.</Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!!success && (
        <Text accessibilityRole="alert" style={s.body}>
          {success}
        </Text>
      )}
      {button("Refresh team", () => void act(), false, true)}
      {busy && <ActivityIndicator color="#15211D" />}
      {!data ? (
        <Text style={s.body}>Loading your team…</Text>
      ) : (
        <>
          {data.invitations.map((i: any) => (
            <View style={s.card} key={i.id}>
              <Text style={s.heading}>Invitation to {i.name}</Text>
              <Text style={s.body}>Role: {i.role}</Text>
              <Text style={s.muted}>
                Expires {when(i.expires_at)} (Ireland)
              </Text>
              <Text style={s.body}>
                Accepting grants the selected team role. Payment responsibility
                requires a separate fixture-specific acceptance.
              </Text>
              {i.can_respond ? (
                <>
                  {button(
                    "Accept invitation",
                    () =>
                      void act(`/v1/invitations/${i.id}/respond`, {
                        accept: true,
                      }),
                  )}
                  {button(
                    "Decline invitation",
                    () =>
                      void act(`/v1/invitations/${i.id}/respond`, {
                        accept: false,
                      }),
                    false,
                    true,
                  )}
                </>
              ) : (
                <Text style={s.error}>
                  This invitation is no longer available. Ask the owner for a
                  new invitation.
                </Text>
              )}
            </View>
          ))}
          {data.can_create && (
            <View style={s.card}>
              <Text style={s.heading}>
                {data.organisations.length
                  ? "Create another club workspace"
                  : "Create your club workspace"}
              </Text>
              {input("Club or organisation name", name, setName)}
              {input("County", county, setCounty)}
              {button(
                "Create workspace",
                () => void act("/v1/organisations", { name, county }),
                name.trim().length < 3 || county.trim().length < 2,
              )}
            </View>
          )}
          {!data.can_create && (
            <Text style={s.body}>
              Your account has reached the {data.membership_limit}-organisation
              limit.
            </Text>
          )}
          <Text style={s.heading}>Choose team to manage</Text>
          {data.organisations.map((o: any) => (
            <View key={o.id}>
              {button(
                `${o.name} · ${o.role}${o.id === (selected || (data.organisations.length === 1 ? data.organisations[0].id : "")) ? " ✓" : ""}`,
                () => {
                  setSelected(o.id);
                  setEmail("");
                  setRole("manager");
                },
                false,
                true,
              )}
            </View>
          ))}
          {data.organisations
            .filter(
              (o: any) =>
                o.id ===
                (selected ||
                  (data.organisations.length === 1
                    ? data.organisations[0].id
                    : "")),
            )
            .map((o: any) => (
              <View style={s.card} key={o.id}>
                <Text style={s.heading}>{o.name}</Text>
                <Text style={s.muted}>Your role: {o.role}</Text>
                <OwnershipHandover
                  key={o.id}
                  org={o}
                  request={request}
                  refresh={() => act()}
                />
                {o.members.map((m: any) => (
                  <View key={m.user_id} style={s.item}>
                    <Text style={s.label}>{m.full_name}</Text>
                    <Text style={s.muted}>
                      {m.email} · {m.role}
                    </Text>
                    {o.role === "owner" &&
                      m.role !== "owner" &&
                      button(
                        `Remove ${m.full_name}`,
                        () =>
                          void act(
                            `/v1/organisations/${o.id}/members/${m.user_id}`,
                            { role: "remove" },
                          ),
                        false,
                        true,
                      )}
                  </View>
                ))}
                {o.role === "owner" && (
                  <>
                    <Text style={s.heading}>Invite a teammate</Text>
                    <Text style={s.body}>
                      Invite an existing or new teammate. They must verify their
                      email and accept before gaining access. Invitations expire
                      after seven days; emails stay in the local inbox.
                    </Text>
                    {input("Email address", email, setEmail, true)}
                    {["manager", "finance"].map((r) => (
                      <Pressable
                        key={r}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: role === r }}
                        disabled={busy}
                        onPress={() => setRole(r)}
                        style={[s.option, role === r && s.chosen]}
                      >
                        <Text>
                          {role === r ? "●" : "○"}{" "}
                          {r === "manager"
                            ? "Manager — manage cover requests"
                            : "Finance — assigned payments"}
                        </Text>
                      </Pressable>
                    ))}
                    {button(
                      "Send local invitation",
                      () =>
                        void act(`/v1/organisations/${o.id}/invite`, {
                          email,
                          role,
                        }),
                      !email.trim(),
                    )}
                    {!!o.sent_invitations?.length && (
                      <>
                        <Text style={s.heading}>Sent invitations</Text>
                        <Text style={s.muted}>
                          Latest 50 invitations, pending first.
                        </Text>
                        {o.sent_invitations.map((i: any) => (
                          <View key={i.id} style={s.item}>
                            <Text style={s.label}>{i.invitee_email}</Text>
                            <Text style={s.body}>
                              {i.role} · {i.status}
                            </Text>
                            <Text style={s.muted}>
                              Expires {when(i.expires_at)} (Ireland)
                            </Text>
                            {i.status === "pending" && (
                              <>
                                {button(
                                  "Resend invitation",
                                  () =>
                                    void act(
                                      `/v1/organisations/${o.id}/invitations/${i.id}/resend`,
                                      {},
                                    ),
                                  false,
                                  true,
                                )}
                                {button(
                                  "Revoke invitation",
                                  () =>
                                    void act(
                                      `/v1/organisations/${o.id}/invitations/${i.id}/revoke`,
                                      {},
                                    ),
                                  false,
                                  true,
                                )}
                              </>
                            )}
                          </View>
                        ))}
                      </>
                    )}
                  </>
                )}
              </View>
            ))}
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 14 },
  card: { backgroundColor: "#fff", padding: 20, borderRadius: 18, gap: 14 },
  title: { fontSize: 28, fontWeight: "700", color: "#193d30" },
  heading: { fontSize: 21, fontWeight: "700", color: "#193d30" },
  body: { fontSize: 15, lineHeight: 23, color: "#29493e" },
  muted: { fontSize: 13, lineHeight: 20, color: "#63746c" },
  label: { fontSize: 15, fontWeight: "600", color: "#29493e" },
  error: { fontSize: 15, color: "#973f2d" },
  input: {
    borderWidth: 1,
    borderColor: "#d7e2d6",
    borderRadius: 10,
    padding: 13,
    fontSize: 16,
  },
  button: {
    padding: 14,
    borderRadius: 12,
    alignItems: "center",
    backgroundColor: "#15211D",
  },
  buttonText: { fontWeight: "700", color: "#fff" },
  secondary: { backgroundColor: "#edf3ec" },
  secondaryText: { color: "#15211D" },
  disabled: { opacity: 0.5 },
  item: {
    borderTopWidth: 1,
    borderTopColor: "#d7e2d6",
    paddingTop: 16,
    gap: 10,
  },
  option: {
    padding: 14,
    borderWidth: 1,
    borderColor: "#d7e2d6",
    borderRadius: 10,
  },
  chosen: { backgroundColor: "#edf3ec", borderColor: "#15211D" },
});
