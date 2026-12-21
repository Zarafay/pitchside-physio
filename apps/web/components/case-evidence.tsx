"use client";
import { useEffect, useRef, useState } from "react";
import { CaseFiles } from "./case-files";

type Request = (path: string, method?: string, body?: any) => Promise<any>;
const when = (value: string) =>
  new Date(value).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function CaseEvidence({
  caseId,
  request,
  onChange,
  onReviewVersion,
}: {
  caseId: string;
  request: Request;
  onChange: () => Promise<void>;
  onReviewVersion?: (caseId: string, version: number) => void;
}) {
  const [open, setOpen] = useState(false),
    [data, setData] = useState<any>(null),
    [page, setPage] = useState(1),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [question, setQuestion] = useState(""),
    [respondent, setRespondent] = useState("");
  const retry = useRef<{ payload: string; key: string } | null>(null);
  async function load(
    next = page,
    filePage = data?.supporting_files?.page || 1,
  ) {
    const snapshot = await request(
      `/v1/cases/${caseId}/evidence?page=${next}&file_page=${filePage}`,
    );
    setData(snapshot);
    onReviewVersion?.(caseId, snapshot.review_version);
    setPage(next);
  }
  useEffect(() => {
    if (!open) return;
    let active = true;
    request(`/v1/cases/${caseId}/evidence?page=1`)
      .then((d) => {
        if (active) {
          setData(d);
          onReviewVersion?.(caseId, d.review_version);
          setPage(1);
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [caseId, open, request, onReviewVersion]);
  async function act(path: string, body: any) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await request(path, "POST", body);
      await load();
      await onChange();
    } catch (e: any) {
      setError(e.message);
      throw e;
    } finally {
      setBusy(false);
    }
  }
  async function send() {
    const payload = JSON.stringify({ respondent, question: question.trim() });
    if (retry.current?.payload !== payload)
      retry.current = { payload, key: crypto.randomUUID() };
    try {
      await act(`/v1/admin/cases/${caseId}/evidence`, {
        respondent_id: respondent,
        question,
        request_key: retry.current.key,
        review_version: data.review_version,
      });
      setQuestion("");
      retry.current = null;
    } catch {}
  }
  return (
    <div className="stack">
      <button
        className="button secondary"
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        {open ? "Hide private case evidence" : "Private case evidence"}
      </button>
      {open && (
        <>
          <p>
            Only the addressed participant and support can read each request and
            response. Responses do not decide the case or change payment.
          </p>
          {error && (
            <p role="alert" className="notice">
              {error}
            </p>
          )}
          <button
            className="button secondary"
            type="button"
            disabled={busy}
            onClick={() => void load().catch((e) => setError(e.message))}
          >
            Refresh case evidence
          </button>
          {!data ? (
            <p>Loading private requests…</p>
          ) : (
            <>
              <CaseFiles
                caseId={caseId}
                data={data.supporting_files}
                request={request}
                disabled={busy}
                refresh={(filePage) => load(page, filePage)}
              />
              {data.is_admin && data.case_status !== "resolved" && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void send();
                  }}
                  className="stack"
                >
                  <label>
                    Request information from
                    <select
                      value={respondent}
                      onChange={(e) => setRespondent(e.target.value)}
                      required
                    >
                      <option value="">Choose a booking participant</option>
                      {data.respondents.map((p: any) => (
                        <option key={p.id} value={p.id}>
                          {p.full_name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Private question
                    <textarea
                      required
                      minLength={10}
                      maxLength={4000}
                      value={question}
                      onChange={(e) => setQuestion(e.target.value)}
                    />
                  </label>
                  <p>
                    Response requested within {data.response_hours} hours. Late
                    responses remain possible while the request is open.
                  </p>
                  <button className="button" type="submit" disabled={busy}>
                    Request private information
                  </button>
                </form>
              )}
              {!data.requests.length && (
                <p>No information requests are visible to you.</p>
              )}
              {data.requests.map((r: any) => (
                <div className="notice stack" key={r.id}>
                  <strong>
                    {r.respondent_name ? `${r.respondent_name} · ` : ""}
                    {r.status}
                  </strong>
                  <p>Response due {when(r.due_at)} (Ireland)</p>
                  <p style={{ whiteSpace: "pre-wrap" }}>{r.question}</p>
                  {r.response && (
                    <p style={{ whiteSpace: "pre-wrap" }}>
                      <strong>Private response:</strong> {r.response}
                    </p>
                  )}
                  {r.is_respondent &&
                    data.can_respond &&
                    r.status === "awaiting" && (
                      <CaseReply
                        r={r}
                        busy={busy}
                        submit={(body) =>
                          act(
                            `/v1/cases/${caseId}/evidence/${r.id}/reply`,
                            body,
                          )
                        }
                      />
                    )}
                  {data.is_admin &&
                    data.case_status !== "resolved" &&
                    r.status === "awaiting" && (
                      <button
                        className="button secondary"
                        disabled={busy}
                        onClick={() =>
                          void act(
                            `/v1/admin/cases/${caseId}/evidence/${r.id}/withdraw`,
                            {
                              revision: r.revision,
                              review_version: data.review_version,
                            },
                          ).catch(() => {})
                        }
                      >
                        Withdraw this request
                      </button>
                    )}
                </div>
              ))}
              <div className="row gap">
                <button
                  className="button secondary"
                  disabled={busy || page === 1}
                  onClick={() =>
                    void load(page - 1).catch((e) => setError(e.message))
                  }
                >
                  Previous requests
                </button>
                <span>Page {page}</span>
                <button
                  className="button secondary"
                  disabled={busy || !data.has_more}
                  onClick={() =>
                    void load(page + 1).catch((e) => setError(e.message))
                  }
                >
                  Next requests
                </button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
function CaseReply({
  r,
  busy,
  submit,
}: {
  r: any;
  busy: boolean;
  submit: (body: any) => Promise<void>;
}) {
  const [response, setResponse] = useState("");
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void submit({ revision: r.revision, response })
          .then(() => setResponse(""))
          .catch(() => {});
      }}
    >
      <label>
        Your private response
        <textarea
          required
          minLength={10}
          maxLength={8000}
          value={response}
          onChange={(e) => setResponse(e.target.value)}
        />
      </label>
      <button className="button" type="submit" disabled={busy}>
        Send private response
      </button>
    </form>
  );
}
