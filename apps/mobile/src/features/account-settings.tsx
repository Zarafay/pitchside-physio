import { hosted } from "../api-url";
import { SecurityActivity } from "./security-activity";
import { AccountSessions } from "./account-sessions";
import { EmailIdentity } from "./email-identity";
import { PushSettings } from "./push-settings";
import { AccountDeletion } from "./account-deletion";
import { AccountExport } from "./account-export";
import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { irelandToUTC } from "@pitchside/contracts/time";

type Preferences = { discovery: boolean; messages: boolean; push: boolean };
type Block = { id: string; starts_at: string; ends_at: string; label: string };
type Request = (path: string, method?: string, data?: any) => Promise<any>;
const when = (value: string) =>
  new Date(value).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });

export function AccountSettings({
  mode,
  me,
  request,
  setMe,
}: {
  mode: "settings" | "availability";
  me: any;
  request: Request;
  setMe: (value: any) => void;
}) {
  const [preferences, setPreferences] = useState<Preferences>(me.notifications);
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [loading, setLoading] = useState(mode === "availability");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [startDate, setStartDate] = useState("");
  const [startTime, setStartTime] = useState("09:00");
  const [endDate, setEndDate] = useState("");
  const [endTime, setEndTime] = useState("17:00");
  const [label, setLabel] = useState("");
  const [removeId, setRemoveId] = useState<string | null>(null);
  useEffect(() => {
    if (mode !== "availability" || !me.is_practitioner) return;
    let active = true;
    void request("/v1/availability")
      .then((value) => {
        if (active) setBlocks(value);
      })
      .catch((e) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [mode, me.is_practitioner, request]);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      await fn();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const button = (title: string, onPress: () => void, secondary = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      onPress={onPress}
      style={[s.button, secondary && s.secondary, busy && s.disabled]}
    >
      <Text style={[s.buttonText, secondary && s.secondaryText]}>{title}</Text>
    </Pressable>
  );
  const input = (
    name: string,
    value: string,
    set: (v: string) => void,
    placeholder: string,
    maxLength: number,
  ) => (
    <View>
      <Text style={s.label}>{name}</Text>
      <TextInput
        accessibilityLabel={name}
        value={value}
        onChangeText={set}
        placeholder={placeholder}
        maxLength={maxLength}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!busy}
        style={s.input}
      />
    </View>
  );
  const toggle = (
    key: "discovery" | "messages" | "push",
    title: string,
    description: string,
  ) => (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={title}
      accessibilityState={{ checked: preferences[key], disabled: busy }}
      disabled={busy}
      onPress={() => {
        setPreferences({ ...preferences, [key]: !preferences[key] });
        setSuccess("");
      }}
      style={s.option}
    >
      <View style={s.optionCopy}>
        <Text style={s.label}>{title}</Text>
        <Text style={s.body}>{description}</Text>
      </View>
      <Text style={[s.pill, !preferences[key] && s.off]}>
        {preferences[key] ? "On" : "Off"}
      </Text>
    </Pressable>
  );
  return (
    <>
      <Text style={s.title}>
        {mode === "settings" ? "Account preferences." : "Your availability."}
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {!!success && (
        <Text accessibilityLiveRegion="polite" style={s.success}>
          {success}
        </Text>
      )}
      {mode === "settings" && (
        <View style={s.card}>
          <Text style={s.heading}>Workspace access</Text>
          <Text style={s.body}>
            {me.is_admin
              ? "Administrator access"
              : me.staff_permissions?.length
                ? me.staff_permissions.join(" · ") + " staff access"
                : "Standard account access — no staff permissions"}
          </Text>
          <Text style={s.body}>
            Staff access requires authenticator verification. Contact support if
            you did not expect an access change.
          </Text>
          {button(
            "Refresh workspace access",
            () =>
              void act(async () => {
                const updated = await request("/v1/me");
                setMe(updated);
              }),
            true,
          )}
        </View>
      )}
      {mode === "settings" && <PushSettings request={request} />}
      {mode === "settings" && (
        <>
          <SecurityActivity key={`security-${me.id}`} request={request} />
          <AccountSessions key={`sessions-${me.id}`} request={request} />
        </>
      )}
      {mode === "settings" && <EmailIdentity key={me.id} request={request} />}
      {mode === "settings" ? (
        <View style={s.card}>
          <Text style={s.heading}>Notification preferences</Text>
          {toggle(
            "discovery",
            "Opportunity emails",
            "New matching fixtures and role opportunities.",
          )}
          {toggle(
            "messages",
            "Message emails",
            "An email when a new message is released to you.",
          )}
          {toggle(
            "push",
            "Push alerts across devices",
            "Allow registered devices to receive alerts when push delivery is configured.",
          )}
          <Text style={s.body}>
            Booking, payment, account security and verification emails stay
            enabled. Your inbox remains available when optional emails are off.{" "}
            {hosted
              ? "Emails go to your account address."
              : "Email is captured locally."}
          </Text>
          {button("Save notification preferences", () =>
            act(async () => {
              await request("/v1/preferences", "PATCH", preferences);
              const updated = await request("/v1/me");
              setMe(updated);
              setPreferences(updated.notifications);
              setSuccess("Notification preferences saved across your account.");
            }),
          )}
        </View>
      ) : !me.is_practitioner ? (
        <Text style={s.body}>
          Availability is managed from a practitioner account.
        </Text>
      ) : (
        <>
          <Text style={s.body}>
            Mark when you cannot take cover. All dates and times use Ireland
            time. Existing bookings must be resolved before blocking their time.
          </Text>
          <View style={s.card}>
            <Text style={s.heading}>Add unavailable time</Text>
            {input("Start date", startDate, setStartDate, "YYYY-MM-DD", 10)}
            {input("Start time", startTime, setStartTime, "HH:mm", 5)}
            {input("End date", endDate, setEndDate, "YYYY-MM-DD", 10)}
            {input("End time", endTime, setEndTime, "HH:mm", 5)}
            {input(
              "Private label",
              label,
              setLabel,
              "For example, annual leave",
              120,
            )}
            {button("Block this time", () =>
              act(async () => {
                if (!label.trim())
                  throw new Error("Add a private label for this time.");
                if (
                  !/^\d{4}-\d{2}-\d{2}$/.test(startDate) ||
                  !/^\d{4}-\d{2}-\d{2}$/.test(endDate) ||
                  !/^\d{2}:\d{2}$/.test(startTime) ||
                  !/^\d{2}:\d{2}$/.test(endTime)
                )
                  throw new Error("Use YYYY-MM-DD dates and HH:mm times.");
                const starts_at = irelandToUTC(`${startDate}T${startTime}`);
                const ends_at = irelandToUTC(`${endDate}T${endTime}`);
                if (new Date(ends_at) <= new Date(starts_at))
                  throw new Error("End must be after start.");
                await request("/v1/availability", "POST", {
                  starts_at,
                  ends_at,
                  label: label.trim(),
                });
                setBlocks(await request("/v1/availability"));
                setLabel("");
                setSuccess(
                  "Unavailable time saved. New bookings cannot overlap this time.",
                );
              }),
            )}
          </View>
          <Text style={s.heading}>Blocked time</Text>
          {loading ? (
            <ActivityIndicator color="#15211D" />
          ) : !blocks.length ? (
            <Text style={s.body}>No unavailable time added yet.</Text>
          ) : (
            blocks.map((block) => (
              <View style={s.card} key={block.id}>
                <Text style={s.label}>{block.label}</Text>
                <Text style={s.body}>
                  {when(block.starts_at)} – {when(block.ends_at)}
                </Text>
                {removeId === block.id ? (
                  <>
                    <Text style={s.body}>
                      Remove this block and allow new bookings during this time?
                    </Text>
                    {button("Confirm removal", () =>
                      act(async () => {
                        await request(
                          `/v1/availability/${block.id}/remove`,
                          "POST",
                          {},
                        );
                        setBlocks(await request("/v1/availability"));
                        setRemoveId(null);
                        setSuccess("Unavailable time removed.");
                      }),
                    )}
                    {button("Keep block", () => setRemoveId(null), true)}
                  </>
                ) : (
                  button("Remove block", () => setRemoveId(block.id), true)
                )}
              </View>
            ))
          )}
        </>
      )}
      {mode === "settings" && (
        <>
          <AccountExport request={request} />
          <AccountDeletion request={request} />
        </>
      )}
    </>
  );
}
const s = StyleSheet.create({
  title: {
    fontSize: 32,
    fontWeight: "800",
    color: "#203e2e",
    marginVertical: 18,
    letterSpacing: -1,
  },
  heading: {
    fontSize: 21,
    fontWeight: "700",
    color: "#15211D",
    marginBottom: 16,
  },
  label: { fontSize: 15, fontWeight: "600", color: "#15211D", marginBottom: 6 },
  body: { fontSize: 14, lineHeight: 22, color: "#65765f", marginBottom: 14 },
  card: {
    backgroundColor: "white",
    padding: 20,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#e0e6d9",
    marginBottom: 20,
  },
  input: {
    borderWidth: 1,
    borderColor: "#d7dfce",
    borderRadius: 8,
    padding: 14,
    color: "#203e2e",
    fontSize: 16,
    marginBottom: 16,
    minHeight: 50,
  },
  button: {
    backgroundColor: "#15211D",
    borderRadius: 8,
    padding: 15,
    alignItems: "center",
    marginBottom: 12,
  },
  buttonText: { color: "white", fontSize: 14, fontWeight: "700" },
  secondary: { backgroundColor: "#eaf0e3" },
  secondaryText: { color: "#15211D" },
  disabled: { opacity: 0.5 },
  error: {
    backgroundColor: "#fff0eb",
    padding: 14,
    borderRadius: 8,
    color: "#963a26",
    marginBottom: 16,
  },
  success: {
    backgroundColor: "#e5efda",
    padding: 14,
    borderRadius: 8,
    color: "#245535",
    marginBottom: 16,
  },
  note: {
    borderTopWidth: 1,
    borderColor: "#e0e6d9",
    paddingTop: 18,
    marginTop: 12,
  },
  option: {
    flexDirection: "row",
    alignItems: "center",
    gap: 16,
    paddingVertical: 10,
  },
  optionCopy: { flex: 1 },
  pill: {
    backgroundColor: "#d5edbc",
    color: "#245535",
    borderRadius: 18,
    paddingVertical: 8,
    paddingHorizontal: 12,
    fontWeight: "700",
  },
  off: { backgroundColor: "#edf0e9", color: "#65765f" },
});
