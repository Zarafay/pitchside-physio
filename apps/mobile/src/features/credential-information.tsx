import { useState } from "react";
import { View, Text, TextInput, Pressable } from "react-native";

export function CredentialInformation({
  credential: c,
  credentials,
  request,
  reload,
  practitioner = true,
}: {
  practitioner?: boolean;
  credential: any;
  credentials: any[];
  request: (path: string, method?: string, body?: any) => Promise<any>;
  reload: () => Promise<void>;
}) {
  const [response, setResponse] = useState(""),
    [replacement, setReplacement] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [history, setHistory] = useState<any>(null),
    [page, setPage] = useState(1);
  const current = c.information_request;
  async function loadHistory(next: number) {
    setBusy(true);
    setError("");
    try {
      await reload();
      setHistory(
        await request(`/v1/credentials/${c.id}/information?page=${next}`),
      );
      setPage(next);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function respond() {
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/credentials/${c.id}/information/${current.id}/respond`,
        "POST",
        { response, replacement_id: replacement },
      );
      setResponse("");
      setReplacement(null);
      setHistory(null);
      await reload();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 10, marginTop: 10 }}>
      {current && (
        <>
          <Text style={{ fontWeight: "700" }}>
            {current.responded_at
              ? "Response awaiting review"
              : "Additional information requested"}
          </Text>
          <Text selectable>{current.question}</Text>
          {!!current.response && (
            <Text selectable>Response: {current.response}</Text>
          )}
          {!!current.replacement_id && (
            <Text>
              Replacement: {current.replacement_label || "Linked evidence"}.
              Separate review required.
            </Text>
          )}
          {practitioner && !current.responded_at && (
            <>
              <Text>Your response for {c.label}</Text>
              <TextInput
                accessibilityLabel={`Your response for ${c.label}`}
                multiline
                maxLength={4000}
                value={response}
                onChangeText={setResponse}
                style={{
                  borderWidth: 1,
                  borderColor: "#6c7c79",
                  borderRadius: 8,
                  padding: 12,
                  minHeight: 100,
                  textAlignVertical: "top",
                }}
              />
              <Text>
                Optional: upload a replacement below first, then link it here.
              </Text>
              <ReviewButton
                title={
                  replacement === null
                    ? "No replacement selected ✓"
                    : "Remove replacement link"
                }
                onPress={() => setReplacement(null)}
                disabled={busy}
              />
              {credentials
                .filter((r) => r.id !== c.id && r.kind === c.kind)
                .map((r) => (
                  <ReviewButton
                    key={r.id}
                    title={`${r.label}${replacement === r.id ? " ✓" : ""}`}
                    onPress={() => setReplacement(r.id)}
                    disabled={busy}
                  />
                ))}
              <Text>Your response does not grant approval.</Text>
              <ReviewButton
                title={busy ? "Submitting…" : "Submit response"}
                disabled={busy || response.trim().length < 10}
                onPress={respond}
              />
            </>
          )}
        </>
      )}
      {!!error && <Text accessibilityRole="alert">{error}</Text>}
      <ReviewButton
        title={history ? "Hide review history" : "View review history"}
        disabled={busy}
        onPress={() => (history ? setHistory(null) : void loadHistory(1))}
      />
      {history && (
        <>
          {!history.items.length && (
            <Text>No information requests recorded.</Text>
          )}
          {history.items.slice(0, 25).map((i: any) => (
            <View key={i.id} style={{ gap: 6, paddingVertical: 8 }}>
              <Text>
                {new Date(i.created_at).toLocaleDateString("en-IE", {
                  timeZone: "Europe/Dublin",
                })}{" "}
                ·{" "}
                {i.outcome?.replaceAll("_", " ") ||
                  (i.responded_at ? "Awaiting decision" : "Awaiting response")}
              </Text>
              <Text selectable>{i.question}</Text>
              {!!i.response && <Text selectable>Response: {i.response}</Text>}
              {!!i.decision_note && <Text>Decision: {i.decision_note}</Text>}
              {!!i.replacement_id && (
                <Text>
                  Replacement:{" "}
                  {i.replacement_label || "Document no longer available"}.
                </Text>
              )}
            </View>
          ))}
          <ReviewButton
            title="Newer reviews"
            disabled={busy || page === 1}
            onPress={() => loadHistory(page - 1)}
          />
          <ReviewButton
            title="Older reviews"
            disabled={busy || history.items.length <= 25}
            onPress={() => loadHistory(page + 1)}
          />
        </>
      )}
    </View>
  );
}

function ReviewButton({
  title,
  disabled = false,
  onPress,
}: {
  title: string;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 48,
        paddingVertical: 13,
        paddingHorizontal: 16,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: "#d6dfcc",
        backgroundColor: "#edf2e5",
        opacity: disabled ? 0.5 : pressed ? 0.75 : 1,
        justifyContent: "center",
      })}
    >
      <Text
        style={{
          color: "#1d604a",
          fontSize: 16,
          fontWeight: "700",
          textAlign: "center",
        }}
      >
        {title}
      </Text>
    </Pressable>
  );
}
