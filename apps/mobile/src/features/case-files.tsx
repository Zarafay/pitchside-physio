import { useState } from "react";
import { Text, View, Pressable, TextInput } from "react-native";
import { randomUUID } from "expo-crypto";
import { chooseCaseFile, saveCaseFile } from "./case-file-device";
import { useSession } from "../components/session";

export function CaseFiles({
  caseId,
  data,
  request,
  refresh,
  disabled,
}: {
  caseId: string;
  data: any;
  request: (path: string, method?: string, body?: any) => Promise<any>;
  refresh: (page?: number) => Promise<void>;
  disabled: boolean;
}) {
  const { isCurrentSession } = useSession();
  const [file, setFile] =
      useState<Awaited<ReturnType<typeof chooseCaseFile>>>(null),
    [label, setLabel] = useState(""),
    [target, setTarget] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const [retry, setRetry] = useState<{ payload: string; key: string } | null>(
    null,
  );
  const targets = [
    ...(data.can_add_report_file
      ? [{ id: "report", question: "My original report" }]
      : []),
    ...data.upload_requests,
  ];
  const selected = targets.some((t: any) => t.id === target)
    ? target
    : targets[0]?.id || "";
  async function act(work: () => Promise<void>) {
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await work();
    } catch (e: any) {
      if (isCurrentSession()) setError(e.message);
    } finally {
      if (isCurrentSession()) setBusy(false);
    }
  }
  const button = (
    title: string,
    action: () => Promise<void>,
    unavailable = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy || disabled || unavailable}
      onPress={() => void act(action)}
      style={{
        padding: 12,
        borderRadius: 10,
        backgroundColor: "#e8eee2",
        opacity: busy || disabled || unavailable ? 0.5 : 1,
      }}
    >
      <Text style={{ color: "#244c3c", fontWeight: "700" }}>{title}</Text>
    </Pressable>
  );
  async function upload() {
    if (!file || !selected) return;
    const body = {
      label: label.trim(),
      mime: file.mime,
      content: file.content,
      request_id: selected === "report" ? null : selected,
    };
    const payload = JSON.stringify(body);
    const attempt =
      retry?.payload === payload ? retry : { payload, key: randomUUID() };
    setRetry(attempt);
    const result = await request(`/v1/cases/${caseId}/files`, "POST", {
      ...body,
      upload_key: attempt.key,
    });
    if (!isCurrentSession()) return;
    setFile(null);
    setLabel("");
    setRetry(null);
    setMessage(
      result.replayed
        ? "This upload was already received. Check its status below."
        : "File received. Refresh to check its safety scan.",
    );
    await refresh(1);
  }
  return (
    <View style={{ gap: 12 }}>
      <Text style={{ fontWeight: "700", fontSize: 18 }}>Supporting files</Text>
      <Text>
        Optional booking evidence, visible only to the uploader and support.
        PDF, PNG or JPEG up to 10 MB. Do not include patient records. A safety
        scan does not verify authenticity.
      </Text>
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: "#9b3333" }}>
          {error}
        </Text>
      )}
      {!!message && <Text accessibilityLiveRegion="polite">{message}</Text>}
      {!!targets.length && (
        <>
          <Text>Supporting</Text>
          {targets.map((t: any) => (
            <Pressable
              key={t.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected === t.id }}
              disabled={busy || disabled}
              onPress={() => setTarget(t.id)}
              style={{
                padding: 12,
                backgroundColor: selected === t.id ? "#e8eee2" : "#f3f6ef",
                borderRadius: 10,
              }}
            >
              <Text>
                {selected === t.id ? "Selected: " : ""}
                {t.question}
              </Text>
            </Pressable>
          ))}
          <Text>File description</Text>
          <TextInput
            accessibilityLabel="File description"
            value={label}
            onChangeText={setLabel}
            maxLength={120}
            editable={!busy && !disabled}
            style={{
              borderWidth: 1,
              borderColor: "#ccd6c8",
              borderRadius: 10,
              padding: 12,
            }}
          />
          {button(
            file ? "Choose a different file" : "Choose supporting file",
            async () => {
              const picked = await chooseCaseFile();
              if (picked && isCurrentSession()) {
                setFile(picked);
                setRetry(null);
              }
            },
          )}
          {!!file && <Text>{file.name}</Text>}
          {button(
            "Upload private file",
            upload,
            !file || label.trim().length < 3,
          )}
        </>
      )}
      {!data.files.length && (
        <Text>No supporting files are visible to you.</Text>
      )}
      {data.files.map((f: any) => (
        <View
          key={f.id}
          style={{
            gap: 8,
            padding: 12,
            backgroundColor: "#f3f6ef",
            borderRadius: 10,
          }}
        >
          <Text style={{ fontWeight: "700" }}>{f.label}</Text>
          <Text>
            {f.status} · {Math.ceil(f.size_bytes / 1024)} KB
          </Text>
          {f.status === "clean" &&
            button("Download private file", async () => {
              const bytes = await request(
                `/v1/cases/${caseId}/files/${f.id}/download`,
              );
              const suffix =
                f.mime === "application/pdf"
                  ? "pdf"
                  : f.mime === "image/png"
                    ? "png"
                    : "jpg";
              const outcome = await saveCaseFile(
                bytes,
                `case-evidence-${f.id}.${suffix}`,
                f.mime,
                isCurrentSession,
              );
              if (isCurrentSession())
                setMessage(
                  outcome === "cancelled"
                    ? "Saving cancelled."
                    : outcome === "saved"
                      ? "File saved. Keep the downloaded copy private."
                      : "File opened for saving. Keep any saved copy private.",
                );
            })}
          {["uploading", "queued", "scanning"].includes(f.status) && (
            <Text>
              Safety check pending. Refresh this case to see the result.
            </Text>
          )}
          {f.status === "blocked" && (
            <Text>
              This file did not pass its safety check and cannot be downloaded.
            </Text>
          )}
          {f.status === "failed" && (
            <Text>
              {f.uploaded_at
                ? "The safety check could not finish. Contact support to retry it."
                : "The upload could not finish. Choose the file again to start a new upload."}
            </Text>
          )}
        </View>
      ))}
      {button("Previous files", () => refresh(data.page - 1), data.page === 1)}
      <Text>Files page {data.page}</Text>
      {button("Next files", () => refresh(data.page + 1), !data.has_more)}
    </View>
  );
}
