"use client";
import { useRef, useState } from "react";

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
  const [label, setLabel] = useState(""),
    [target, setTarget] = useState(""),
    [file, setFile] = useState<File | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const retry = useRef<{ payload: string; key: string } | null>(null);
  const pending = busy || disabled;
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
    if (pending) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await work();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function upload() {
    if (!file || !selected)
      throw Error("Choose a file and the report or request it supports.");
    if (!file.size || file.size > data.max_file_bytes)
      throw Error("Choose a file up to 10 MB.");
    if (!["application/pdf", "image/png", "image/jpeg"].includes(file.type))
      throw Error("Choose a PDF, PNG or JPEG file.");
    const content = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(Error("Could not read this file."));
      reader.readAsDataURL(file);
    });
    const body = {
      label: label.trim(),
      mime: file.type,
      content,
      request_id: selected === "report" ? null : selected,
    };
    const payload = JSON.stringify(body);
    if (retry.current?.payload !== payload)
      retry.current = { payload, key: crypto.randomUUID() };
    const result = await request(`/v1/cases/${caseId}/files`, "POST", {
      ...body,
      upload_key: retry.current.key,
    });
    // Clear only after the server confirms acceptance; uncertain retries reuse the key.
    setFile(null);
    setLabel("");
    retry.current = null;
    if (input.current) input.current.value = "";
    setMessage(
      result.replayed
        ? "This upload was already received. Check its current status below."
        : "File received. Refresh to check its safety scan.",
    );
    await refresh(1);
  }
  async function download(f: any) {
    const response = await fetch(
      `/api/v1/cases/${caseId}/files/${f.id}/download`,
      { cache: "no-store" },
    );
    if (!response.ok) {
      const body = await response.json();
      throw Error(body.error || "Could not download this file.");
    }
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement("a");
    a.href = url;
    a.download = `case-evidence-${f.id}.${f.mime === "application/pdf" ? "pdf" : f.mime === "image/png" ? "png" : "jpg"}`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <section className="stack" aria-label="Private supporting files">
      <h3>Supporting files</h3>
      <p>
        Optional booking evidence, visible only to the uploader and support. Use
        PDF, PNG or JPEG up to 10 MB. Do not include patient records. A safety
        scan does not verify a file’s authenticity.
      </p>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {message && <p role="status">{message}</p>}
      {!!targets.length && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void act(upload);
          }}
        >
          <label>
            Supporting
            <select
              disabled={pending}
              value={selected}
              onChange={(e) => setTarget(e.target.value)}
            >
              {targets.map((t: any) => (
                <option key={t.id} value={t.id}>
                  {t.question}
                </option>
              ))}
            </select>
          </label>
          <label>
            File description
            <input
              required
              minLength={3}
              maxLength={120}
              disabled={pending}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <label>
            Supporting file
            <input
              ref={input}
              type="file"
              required
              accept="application/pdf,image/png,image/jpeg"
              disabled={pending}
              onChange={(e) => setFile(e.target.files?.[0] || null)}
            />
          </label>
          <button className="button" disabled={pending} type="submit">
            {busy ? "Working…" : "Upload private file"}
          </button>
        </form>
      )}
      {!data.files.length && <p>No supporting files are visible to you.</p>}
      {data.files.map((f: any) => (
        <div className="notice stack" key={f.id}>
          <strong>{f.label}</strong>
          <p>
            {f.owner_name ? `${f.owner_name} · ` : ""}
            {f.status} · {Math.ceil(f.size_bytes / 1024)} KB
          </p>
          {f.status === "clean" && (
            <button
              className="button secondary"
              disabled={pending}
              onClick={() => void act(() => download(f))}
            >
              Download private file
            </button>
          )}
          {["uploading", "queued", "scanning"].includes(f.status) && (
            <p>
              Waiting for its safety check. Refresh this case to see the result.
            </p>
          )}
          {f.status === "blocked" && (
            <p>
              This file did not pass its safety check and cannot be downloaded.
            </p>
          )}
          {f.status === "failed" && (
            <p>
              {f.uploaded_at
                ? "The safety check could not finish. Support can retry it."
                : "The upload could not finish. Choose the file again to start a new upload."}
            </p>
          )}
          {data.is_admin &&
            data.case_status !== "resolved" &&
            f.status === "failed" &&
            f.uploaded_at && (
              <RetryScan
                disabled={pending}
                run={(reason) =>
                  act(async () => {
                    await request(
                      `/v1/admin/cases/${caseId}/files/${f.id}/retry`,
                      "POST",
                      { revision: f.revision, reason },
                    );
                    await refresh();
                  })
                }
              />
            )}
        </div>
      ))}
      <div className="row gap">
        <button
          className="button secondary"
          disabled={pending || data.page === 1}
          onClick={() => void act(() => refresh(data.page - 1))}
        >
          Previous files
        </button>
        <span>Files page {data.page}</span>
        <button
          className="button secondary"
          disabled={pending || !data.has_more}
          onClick={() => void act(() => refresh(data.page + 1))}
        >
          Next files
        </button>
      </div>
    </section>
  );
}
function RetryScan({
  disabled,
  run,
}: {
  disabled: boolean;
  run: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState("");
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void run(reason);
      }}
    >
      <label>
        Reason for retrying safety check
        <textarea
          required
          minLength={10}
          maxLength={1000}
          value={reason}
          disabled={disabled}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      <button className="button secondary" disabled={disabled}>
        Retry safety check
      </button>
    </form>
  );
}
