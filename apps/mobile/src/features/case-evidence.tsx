import { useState } from "react";
import { View, Text, TextInput, Pressable } from "react-native";
import { CaseFiles } from "./case-files";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function CaseEvidence({
  caseId,
  request,
  reload,
}: {
  caseId: string;
  request: Request;
  reload: () => Promise<void>;
}) {
  const [data, setData] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function load(page = 1, filePage = data?.supporting_files?.page || 1) {
    setBusy(true);
    setError("");
    try {
      setData(
        await request(
          `/v1/cases/${caseId}/evidence?page=${page}&file_page=${filePage}`,
        ),
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function reply(r: any, response: string) {
    setBusy(true);
    setError("");
    try {
      await request(`/v1/cases/${caseId}/evidence/${r.id}/reply`, "POST", {
        revision: r.revision,
        response,
      });
      await reload();
      setData(await request(`/v1/cases/${caseId}/evidence?page=${data.page}`));
    } catch (e: any) {
      setError(e.message);
      throw e;
    } finally {
      setBusy(false);
    }
  }
  const button = (title: string, action: () => void, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy || disabled}
      onPress={action}
      style={{
        padding: 12,
        backgroundColor: "#e8eee2",
        borderRadius: 10,
        opacity: busy || disabled ? 0.5 : 1,
      }}
    >
      <Text style={{ color: "#244c3c", fontWeight: "700" }}>{title}</Text>
    </Pressable>
  );
  return (
    <View style={{ gap: 12, marginTop: 12 }}>
      {button(
        data ? "Refresh case evidence" : "Private case evidence",
        () => void load(data?.page || 1),
      )}
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: "#9b3333" }}>
          {error}
        </Text>
      )}
      {data && (
        <>
          <CaseFiles
            caseId={caseId}
            data={data.supporting_files}
            request={request}
            disabled={busy}
            refresh={(filePage) => load(data.page, filePage)}
          />
          <Text>
            Only the addressed participant and support can read each request and
            response. Sending information does not decide the case or change
            payment.
          </Text>
          {!data.requests.length && (
            <Text>No information requests are visible to you.</Text>
          )}
          {data.requests.map((r: any) => (
            <View
              key={r.id}
              style={{
                gap: 10,
                padding: 12,
                backgroundColor: "#f3f6ef",
                borderRadius: 10,
              }}
            >
              <Text style={{ fontWeight: "700" }}>{r.status}</Text>
              <Text>
                Response due{" "}
                {new Date(r.due_at).toLocaleString("en-IE", {
                  timeZone: "Europe/Dublin",
                })}{" "}
                (Ireland)
              </Text>
              <Text selectable>{r.question}</Text>
              {!!r.response && (
                <Text selectable>Private response: {r.response}</Text>
              )}
              {r.is_respondent &&
                data.can_respond &&
                r.status === "awaiting" && (
                  <Reply
                    busy={busy}
                    submit={(response) => reply(r, response)}
                  />
                )}
            </View>
          ))}
          {button(
            "Previous requests",
            () => void load(data.page - 1),
            data.page === 1,
          )}
          <Text>Page {data.page}</Text>
          {button(
            "Next requests",
            () => void load(data.page + 1),
            !data.has_more,
          )}
        </>
      )}
    </View>
  );
}
function Reply({
  busy,
  submit,
}: {
  busy: boolean;
  submit: (response: string) => Promise<void>;
}) {
  const [response, setResponse] = useState("");
  return (
    <View style={{ gap: 10 }}>
      <Text>Your private response</Text>
      <TextInput
        accessibilityLabel="Your private response"
        multiline
        maxLength={8000}
        value={response}
        onChangeText={setResponse}
        style={{
          minHeight: 100,
          borderWidth: 1,
          borderColor: "#ccd6c8",
          borderRadius: 10,
          padding: 12,
          textAlignVertical: "top",
        }}
      />
      <Pressable
        accessibilityRole="button"
        disabled={busy || response.trim().length < 10}
        onPress={() =>
          void submit(response)
            .then(() => setResponse(""))
            .catch(() => {})
        }
        style={{
          padding: 12,
          backgroundColor: "#244c3c",
          borderRadius: 10,
          opacity: busy || response.trim().length < 10 ? 0.5 : 1,
        }}
      >
        <Text style={{ color: "white", fontWeight: "700" }}>
          Send private response
        </Text>
      </Pressable>
    </View>
  );
}
