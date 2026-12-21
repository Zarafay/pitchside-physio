import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import * as Crypto from "expo-crypto";
import { useGuestSupport } from "@pitchside/contracts/use-guest-support";
import {
  supportStatusText,
  supportDateTime,
} from "@pitchside/contracts/support";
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
      style={[styles.button, disabled && { opacity: 0.45 }]}
    >
      <Text style={styles.buttonText}>{title}</Text>
    </Pressable>
  );
}
export function GuestSupportAccess({
  request,
  reference = "",
  email = "",
}: {
  request: Request;
  reference?: string;
  email?: string;
}) {
  const s = useGuestSupport(request, Crypto.randomUUID, reference, email);
  return (
    <View style={styles.stack}>
      <Text accessibilityRole="header" style={styles.title}>
        Track your enquiry
      </Text>
      <Text style={styles.body}>
        Use your reference and the email address you submitted. Verify your
        mailbox to view this enquiry without creating an account.
      </Text>
      {!!s.error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {s.error}
        </Text>
      )}
      {!!s.notice && (
        <Text accessibilityLiveRegion="polite" style={styles.body}>
          {s.notice}
        </Text>
      )}
      {s.expires ? (
        <>
          <Text style={styles.body}>
            Private access ends {supportDateTime(s.expires)}. Leaving this
            screen forgets your access key.
          </Text>
          {s.data && (
            <View style={styles.card}>
              <Text style={styles.title}>
                {supportStatusText(s.data.status)}
              </Text>
              <Text selectable style={styles.body}>
                Reference: {s.data.id}
              </Text>
              <Text style={styles.label}>Your original enquiry</Text>
              <Text selectable style={styles.body}>
                {s.data.message}
              </Text>
              <Text style={styles.body}>
                Submitted {supportDateTime(s.data.created_at)}
              </Text>
              <Text style={styles.label}>Replies · newest first</Text>
              {!s.data.messages?.items.length && (
                <Text style={styles.body}>
                  No replies yet. Add a message below.
                </Text>
              )}
              {s.data.messages?.items.map((m: any) => (
                <View key={m.id} style={styles.card}>
                  <Text style={styles.label}>
                    {m.author_kind === "staff" ? "Pitchside support" : "You"}
                  </Text>
                  <Text style={styles.body}>
                    {supportDateTime(m.created_at)}
                  </Text>
                  <Text selectable style={styles.body}>
                    {m.body}
                  </Text>
                </View>
              ))}
              {!!s.data.messages?.previous_cursor && (
                <Action
                  title="Newer replies"
                  disabled={s.busy}
                  onPress={() =>
                    void s.refresh({ before: s.data.messages.previous_cursor })
                  }
                />
              )}
              {!!s.data.messages?.next_cursor && (
                <Action
                  title="Older replies"
                  disabled={s.busy}
                  onPress={() =>
                    void s.refresh({ after: s.data.messages.next_cursor })
                  }
                />
              )}
              {!!s.data.messages?.reset_required && (
                <Text style={styles.body}>
                  Replies changed. Refresh to return to the latest messages.
                </Text>
              )}
              <Text style={styles.label}>Your reply</Text>
              <TextInput
                accessibilityLabel="Your reply"
                multiline
                maxLength={4000}
                value={s.reply}
                onChangeText={s.setReply}
                editable={!s.busy}
                style={[
                  styles.input,
                  { minHeight: 120, textAlignVertical: "top" },
                ]}
              />
              <Text style={styles.body}>
                Replies stay in this secure enquiry. Sending a reply reopens a
                resolved enquiry.
              </Text>
              <Action
                title="Send reply"
                disabled={s.busy || !s.reply.trim()}
                onPress={() => void s.sendReply()}
              />
              {!!s.data.email_updates && (
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel="Email enquiry updates"
                  aria-checked={s.data.email_updates.enabled}
                  aria-disabled={s.busy}
                  accessibilityState={{
                    checked: s.data.email_updates.enabled,
                    disabled: s.busy,
                  }}
                  disabled={s.busy}
                  onPress={() =>
                    void s.setEmailUpdates(!s.data.email_updates.enabled)
                  }
                  style={styles.consent}
                >
                  <Text style={styles.body}>
                    {s.data.email_updates.enabled ? "☑" : "□"} Email me when
                    support replies or this enquiry changes status.
                  </Text>
                </Pressable>
              )}
            </View>
          )}
          <Action
            title="Refresh enquiry"
            disabled={s.busy}
            onPress={() => void s.refresh()}
          />
          <Action
            title="End guest access"
            disabled={s.busy}
            onPress={() => void s.close()}
          />
        </>
      ) : (
        <>
          <Text style={styles.label}>Enquiry reference</Text>
          <TextInput
            accessibilityLabel="Enquiry reference"
            value={s.reference}
            onChangeText={s.setReference}
            autoCapitalize="none"
            maxLength={36}
            editable={!s.busy && !s.challenge}
            style={styles.input}
          />
          <Text style={styles.label}>Enquiry email address</Text>
          <TextInput
            accessibilityLabel="Enquiry email address"
            keyboardType="email-address"
            autoCapitalize="none"
            value={s.email}
            onChangeText={s.setEmail}
            maxLength={254}
            editable={!s.busy && !s.challenge}
            style={styles.input}
          />
          {!s.challenge && (
            <>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel="Send me a verification code for this enquiry"
                aria-checked={s.consent}
                aria-disabled={s.busy}
                accessibilityState={{ checked: s.consent, disabled: s.busy }}
                disabled={s.busy}
                onPress={() => s.setConsent(!s.consent)}
                style={styles.consent}
              >
                <Text style={styles.body}>
                  {s.consent ? "☑" : "□"} Send me a verification code for this
                  enquiry. After verification, email me reply and status
                  updates; I can turn these off in the enquiry.
                </Text>
              </Pressable>
              <Action
                title={s.busy ? "Requesting…" : "Send verification code"}
                disabled={s.busy || !s.consent}
                onPress={() => void s.requestCode()}
              />
            </>
          )}
          {!!s.challenge && (
            <>
              <Text style={styles.body}>
                If these details match an enquiry, a code will arrive in that
                mailbox. Use the latest code within 10 minutes. Check the
                details if no email arrives.
              </Text>
              <Text style={styles.label}>Verification code</Text>
              <TextInput
                accessibilityLabel="Guest verification code"
                keyboardType="number-pad"
                autoComplete="one-time-code"
                maxLength={8}
                value={s.code}
                onChangeText={s.setCode}
                editable={!s.busy}
                style={styles.input}
              />
              <Action
                title="Verify & view enquiry"
                disabled={s.busy || s.code.length !== 8}
                onPress={() => void s.verify()}
              />
              <Action
                title="Send a new code"
                disabled={s.busy}
                onPress={() => void s.requestCode(true)}
              />
              <Action
                title="Change enquiry details"
                disabled={s.busy}
                onPress={() => void s.close()}
              />
            </>
          )}
        </>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  stack: { gap: 16 },
  title: { fontSize: 24, fontWeight: "800", color: "#15211D" },
  label: { fontSize: 16, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#4B5A51" },
  error: { color: "#A12727" },
  input: {
    borderWidth: 1,
    borderColor: "#CFD8CF",
    borderRadius: 12,
    padding: 14,
    minHeight: 48,
    fontSize: 16,
    backgroundColor: "white",
  },
  button: {
    minHeight: 48,
    borderRadius: 12,
    padding: 14,
    backgroundColor: "#173D2C",
    alignItems: "center",
  },
  buttonText: { fontSize: 15, fontWeight: "700", color: "white" },
  consent: { paddingVertical: 12 },
  card: {
    padding: 18,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#DCE3D9",
    backgroundColor: "white",
    gap: 12,
  },
});
