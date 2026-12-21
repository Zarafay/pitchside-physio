import { GuestSupportAccess } from "./guest-support-access";
import { useEffect, useRef, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import * as Crypto from "expo-crypto";
import { router } from "expo-router";
import {
  contactTopics,
  contactTopicLabels,
} from "@pitchside/contracts/contact";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
function Action({
  title,
  onPress,
  disabled = false,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[s.button, disabled && { opacity: 0.5 }]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
}
export function ContactForm({ request }: { request: Request }) {
  const [track, setTrack] = useState(false),
    [last, setLast] = useState({ reference: "", email: "" });
  return (
    <View style={s.stack}>
      {track ? (
        <GuestSupportAccess
          request={request}
          reference={last.reference}
          email={last.email}
        />
      ) : (
        <ContactIntake
          request={request}
          onReference={(reference, email) => setLast({ reference, email })}
        />
      )}
      <Action
        title={track ? "Return to contact form" : "Track an existing enquiry"}
        onPress={() => setTrack(!track)}
      />
    </View>
  );
}
function ContactIntake({
  request,
  onReference,
}: {
  request: Request;
  onReference: (reference: string, email: string) => void;
}) {
  const [name, setName] = useState(""),
    [email, setEmail] = useState(""),
    [topic, setTopic] = useState<(typeof contactTopics)[number]>("booking"),
    [message, setMessage] = useState(""),
    [consent, setConsent] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [reference, setReference] = useState("");
  const attempt = useRef({ value: "", id: "" });
  async function submit() {
    if (busy) return;
    setBusy(true);
    setError("");
    const body = {
      name: name.trim(),
      email: email.trim(),
      topic,
      message: message.trim(),
      consent,
    };
    const value = JSON.stringify(body);
    if (attempt.current.value !== value)
      attempt.current = { value, id: Crypto.randomUUID() };
    try {
      const r = await request("/v1/contact", "POST", {
        ...body,
        request_id: attempt.current.id,
      });
      setReference(r.reference);
      onReference(r.reference, body.email);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (reference)
    return (
      <View style={s.stack}>
        <Text style={s.title}>Thanks. Your enquiry is with us.</Text>
        <Text style={s.body}>
          Our team will review your message. Keep this reference if you need to
          follow up.
        </Text>
        <Text selectable style={s.body}>
          Reference: {reference}
        </Text>
        <Action title="Back to home" onPress={() => router.replace("/")} />
        <Action
          title="Send another enquiry"
          onPress={() => {
            setReference("");
            setMessage("");
            setConsent(false);
            attempt.current = { value: "", id: "" };
          }}
        />
      </View>
    );
  return (
    <View style={s.stack}>
      <Text style={s.title}>Let’s get you sorted.</Text>
      <Text style={s.body}>
        Send an enquiry. No account needed. For a booking change or dispute, use
        your booking’s support options.
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      <Text style={s.label}>Your name</Text>
      <TextInput
        accessibilityLabel="Your name"
        style={s.input}
        value={name}
        onChangeText={setName}
        maxLength={100}
        autoComplete="name"
        editable={!busy}
      />
      <Text style={s.label}>Email address</Text>
      <TextInput
        accessibilityLabel="Email address"
        style={s.input}
        value={email}
        onChangeText={setEmail}
        maxLength={254}
        autoCapitalize="none"
        keyboardType="email-address"
        autoComplete="email"
        editable={!busy}
      />
      <Text style={s.label}>Enquiry type</Text>
      <View style={s.choices}>
        {contactTopics.map((t) => (
          <Pressable
            key={t}
            accessibilityRole="radio"
            accessibilityState={{ selected: topic === t }}
            disabled={busy}
            onPress={() => setTopic(t)}
            style={[s.chip, topic === t && { backgroundColor: "#DDF75C" }]}
          >
            <Text style={s.body}>{contactTopicLabels[t]}</Text>
          </Pressable>
        ))}
      </View>
      <Text style={s.label}>How can we help?</Text>
      <TextInput
        accessibilityLabel="How can we help?"
        style={[s.input, { minHeight: 120, textAlignVertical: "top" }]}
        value={message}
        onChangeText={setMessage}
        multiline
        maxLength={4000}
        editable={!busy}
      />
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: consent }}
        disabled={busy}
        onPress={() => setConsent(!consent)}
        style={s.consent}
      >
        <Text style={s.body}>
          {consent ? "☑" : "□"} I agree to Pitchside Physio using these details
          to respond to this enquiry.
        </Text>
      </Pressable>
      <Text style={s.body}>
        Please leave out patient records and sensitive medical details. This is
        not an emergency service.
      </Text>
      <Action
        title={busy ? "Sending…" : "Send enquiry"}
        onPress={submit}
        disabled={
          busy ||
          !consent ||
          name.trim().length < 2 ||
          message.trim().length < 10 ||
          !email.trim()
        }
      />
    </View>
  );
}
export function AdminContacts({
  request,
  initialQuery = "",
}: {
  request: Request;
  initialQuery?: string;
}) {
  const [q, setQ] = useState(initialQuery),
    [search, setSearch] = useState(initialQuery),
    [cursor, setCursor] = useState<Record<string, string>>({}),
    [result, setResult] = useState<any>(null),
    [revision, reload] = useState(0);
  const params = new URLSearchParams({ q, ...cursor }).toString(),
    key = `${params}:${revision}`;
  useEffect(() => {
    let active = true;
    request(`/v1/admin/queues/contacts?${params}`)
      .then((data) => {
        if (active) {
          if (data.reset_required) setCursor({});
          else setResult({ key, data });
        }
      })
      .catch((e) => {
        if (active) setResult({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [request, params, key]);
  const data = result?.key === key ? result.data : null;
  return (
    <View style={s.stack}>
      <Text style={s.title}>Contact enquiries</Text>
      <TextInput
        accessibilityLabel="Search enquiries"
        placeholder="Search name, email or reference"
        style={s.input}
        value={search}
        onChangeText={setSearch}
      />
      <Action
        title="Search"
        onPress={() => {
          setQ(search);
          setCursor({});
        }}
      />
      <Action title="Refresh" onPress={() => reload((x) => x + 1)} />
      {result?.key === key && result.error ? (
        <Text accessibilityRole="alert" style={s.error}>
          {result.error}
        </Text>
      ) : !data ? (
        <Text style={s.body}>Loading enquiries…</Text>
      ) : (
        <>
          <Text style={s.body}>{data.total} enquiries</Text>
          {data.items.map((x: any) => (
            <View key={x.id} style={s.card}>
              <Text style={s.label}>{x.name}</Text>
              <Text selectable style={s.body}>
                {x.email}
              </Text>
              <Text style={s.body}>
                {contactTopicLabels[x.topic as keyof typeof contactTopicLabels]}
              </Text>
              <Text style={s.body}>
                {x.email_verified_at
                  ? "Mailbox verified"
                  : "Submitted address · not verified"}
              </Text>
              <Text selectable style={s.message}>
                {x.message}
              </Text>
              <Text style={s.body}>
                {new Date(x.created_at).toLocaleString("en-IE", {
                  timeZone: "Europe/Dublin",
                })}{" "}
                · Ireland
              </Text>
              <Text selectable style={s.body}>
                Reference: {x.id}
              </Text>
              <Action
                title="Manage enquiry"
                onPress={() => router.push(`/support-cases?id=${x.id}`)}
              />
            </View>
          ))}
          {data.previous_cursor && (
            <Action
              title="Previous enquiries"
              onPress={() => setCursor({ before: data.previous_cursor })}
            />
          )}{" "}
          {data.next_cursor && (
            <Action
              title="More enquiries"
              onPress={() => setCursor({ after: data.next_cursor })}
            />
          )}
        </>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 14 },
  title: { fontSize: 30, lineHeight: 34, fontWeight: "800", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 21, color: "#526459" },
  label: { fontSize: 15, fontWeight: "700", color: "#15211D" },
  input: {
    borderWidth: 1,
    borderColor: "#CBD5CA",
    borderRadius: 12,
    padding: 14,
    fontSize: 16,
    color: "#15211D",
    backgroundColor: "white",
  },
  button: {
    backgroundColor: "#173D2C",
    borderRadius: 12,
    padding: 15,
    minHeight: 48,
    alignItems: "center",
  },
  buttonText: { fontSize: 16, fontWeight: "700", color: "white" },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { backgroundColor: "#EFF2EB", padding: 12, borderRadius: 20 },
  consent: { paddingVertical: 10, minHeight: 44 },
  error: { color: "#A12727", fontSize: 14 },
  card: {
    borderWidth: 1,
    borderColor: "#DCE3D9",
    borderRadius: 16,
    padding: 18,
    gap: 10,
    backgroundColor: "white",
  },
  message: { fontSize: 15, lineHeight: 23, color: "#15211D" },
});
