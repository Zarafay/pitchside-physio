"use client";
import { useEffect, useState } from "react";

export function CredentialInformation({
  credential: c,
  credentials = [],
  request,
  onChange,
  practitioner = false,
}: {
  credential: any;
  credentials?: any[];
  request: (path: string, method?: string, body?: any) => Promise<any>;
  onChange: () => Promise<void>;
  practitioner?: boolean;
}) {
  const [response, setResponse] = useState(""),
    [replacement, setReplacement] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [open, setOpen] = useState(false),
    [page, setPage] = useState(1),
    [history, setHistory] = useState<any>(null);
  const current = c.information_request;
  useEffect(() => {
    if (!open) return;
    let active = true;
    setHistory(null);
    request(`/v1/credentials/${c.id}/information?page=${page}`)
      .then((data) => {
        if (active) setHistory(data);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [open, page, c.id, c.review_version, request]);
  async function respond() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/credentials/${c.id}/information/${current.id}/respond`,
        "POST",
        { response, replacement_id: replacement || null },
      );
      setResponse("");
      setReplacement("");
      await onChange();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack">
      {current && (
        <div className="notice">
          <strong>
            {current.responded_at
              ? "Response awaiting review"
              : "Additional information requested"}
          </strong>
          <p style={{ whiteSpace: "pre-wrap" }}>{current.question}</p>
          {current.response && (
            <p style={{ whiteSpace: "pre-wrap" }}>
              Practitioner response: {current.response}
            </p>
          )}
          {current.replacement_id && (
            <p>
              Replacement: {current.replacement_label || "Linked evidence"}.
              Review it separately in this practitioner's credentials; the
              original document is unchanged.
              {!practitioner && (
                <a
                  className="text-link"
                  href={`/verification?filter=all&account=${encodeURIComponent(c.user_id)}`}
                >
                  {" "}
                  View this practitioner’s documents
                </a>
              )}
            </p>
          )}
          {practitioner && !current.responded_at && (
            <div className="stack">
              <label className="field">
                <span>Your response for {c.label}</span>
                <textarea
                  value={response}
                  onChange={(e) => setResponse(e.target.value)}
                  minLength={10}
                  maxLength={4000}
                  rows={3}
                />
              </label>
              <label className="field">
                <span>Link a replacement document (optional)</span>
                <select
                  value={replacement}
                  onChange={(e) => setReplacement(e.target.value)}
                >
                  <option value="">No replacement document</option>
                  {credentials
                    .filter((r) => r.id !== c.id && r.kind === c.kind)
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label} · {r.status}
                      </option>
                    ))}
                </select>
              </label>
              <p className="small">
                Upload replacement evidence below first, then link it here. A
                response does not grant approval.
              </p>
              <button
                type="button"
                className="button secondary"
                disabled={busy || response.trim().length < 10}
                onClick={respond}
              >
                {busy ? "Submitting…" : "Submit response"}
              </button>
            </div>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <button
        type="button"
        className="text-link"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        {open ? "Hide review history" : "View review history"}
      </button>
      {open && (
        <section aria-label={`Review history for ${c.label}`}>
          {!history ? (
            <p role="status">Loading history…</p>
          ) : (
            <>
              {!history.items.length && (
                <p>No information requests recorded.</p>
              )}
              {history.items.slice(0, 25).map((i: any) => (
                <article key={i.id} className="admin-item">
                  <small>
                    {new Date(i.created_at).toLocaleString("en-IE")} ·{" "}
                    {i.outcome ||
                      (i.responded_at
                        ? "Awaiting decision"
                        : "Awaiting response")}
                  </small>
                  <p style={{ whiteSpace: "pre-wrap" }}>{i.question}</p>
                  {i.response && (
                    <p style={{ whiteSpace: "pre-wrap" }}>
                      Response: {i.response}
                    </p>
                  )}
                  {i.decision_note && <p>Decision: {i.decision_note}</p>}
                  {i.replacement_id && (
                    <small>
                      Linked replacement:{" "}
                      {i.replacement_label || "Document no longer available"}
                    </small>
                  )}
                </article>
              ))}
              <div className="row gap">
                <button
                  type="button"
                  className="button secondary"
                  disabled={page === 1}
                  onClick={() => setPage(page - 1)}
                >
                  Newer reviews
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={history.items.length <= 25}
                  onClick={() => setPage(page + 1)}
                >
                  Older reviews
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  );
}
