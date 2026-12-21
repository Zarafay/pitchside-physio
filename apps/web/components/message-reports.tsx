"use client";
import { AdminFilterContent } from "./admin-shell";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function ReportMessage({
  id,
  request,
}: {
  id: string;
  request: Request;
}) {
  const [open, setOpen] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [receipt, setReceipt] = useState("");
  return (
    <div>
      {!open ? (
        <button className="text-link" onClick={() => setOpen(true)}>
          Report message
        </button>
      ) : receipt ? (
        <p role="status">
          Report received.{" "}
          <Link href={`/message-reports?id=${receipt}`}>View your report</Link>
        </p>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            const f = new FormData(e.currentTarget);
            setBusy(true);
            setError("");
            try {
              const r = await request(`/v1/messages/${id}/report`, "POST", {
                category: f.get("category"),
                description: f.get("description"),
              });
              setReceipt(r.id);
            } catch (e: any) {
              setError(e.message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset disabled={busy} className="stack">
            <legend>Report this message</legend>
            <p className="small">
              Only the review team can see your report. Do not include medical
              records or unnecessary personal details.
            </p>
            <label>
              Reason
              <select name="category">
                <option value="abuse">Abuse or harassment</option>
                <option value="privacy">Privacy concern</option>
                <option value="spam">Spam</option>
                <option value="safety">Safety concern</option>
                <option value="other">Other concern</option>
              </select>
            </label>
            <label>
              What should we review?
              <textarea
                name="description"
                required
                minLength={10}
                maxLength={2000}
                rows={3}
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <div className="row">
              <button className="button" type="submit">
                {busy ? "Submitting…" : "Submit report"}
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={() => setOpen(false)}
              >
                Cancel
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </div>
  );
}
export function MessageReports({
  request,
  administrator = false,
}: {
  request: Request;
  administrator?: boolean;
}) {
  const router = useRouter();
  const choose = (id: string) =>
    router.replace(
      administrator
        ? `/admin?tab=message_reports${id ? `&report=${id}` : ""}`
        : `/message-reports${id ? `?id=${id}` : ""}`,
    );
  const params = useSearchParams(),
    linked = params.get(administrator ? "report" : "id") || "",
    selected = linked,
    [filter, setFilter] = useState("attention"),
    [cursors, setCursors] = useState<string[]>([""]),
    [page, setPage] = useState(0),
    [revision, setRevision] = useState(0),
    [listSnapshot, setListSnapshot] = useState<any>(null),
    [detailSnapshot, setDetailSnapshot] = useState<any>(null),
    [actionError, setActionError] = useState({ key: "", message: "" }),
    [busy, setBusy] = useState(false);
  const base = administrator
    ? "/v1/admin/message-reports"
    : "/v1/message-reports";
  const path =
    base +
    "?" +
    new URLSearchParams({
      ...(administrator ? { status: filter } : {}),
      ...(cursors[page] ? { before: cursors[page] } : {}),
    });
  const listKey = `${path}:${revision}`,
    detailKey = `${base}/${selected}:${revision}`;
  const list = listSnapshot?.key === listKey ? listSnapshot : null;
  const evidence =
    selected && detailSnapshot?.key === detailKey ? detailSnapshot : null;
  const result = list?.data,
    detail = evidence?.data;
  const error =
    (actionError.key === detailKey ? actionError.message : "") ||
    list?.error ||
    evidence?.error ||
    "";
  const setError = (message: string) =>
    setActionError({ key: detailKey, message });
  useEffect(() => {
    let live = true;
    request(path)
      .then((data) => {
        if (live) setListSnapshot({ key: listKey, data });
      })
      .catch((e) => {
        if (live) setListSnapshot({ key: listKey, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [path, listKey, request]);
  useEffect(() => {
    let live = true;
    if (selected)
      request(`${base}/${selected}`)
        .then((data) => {
          if (live) setDetailSnapshot({ key: detailKey, data });
        })
        .catch((e) => {
          if (live) setDetailSnapshot({ key: detailKey, error: e.message });
        });
    return () => {
      live = false;
    };
  }, [base, selected, detailKey, request]);
  return (
    <section className="panel padded stack">
      <h2>{administrator ? "Message reports" : "Your message reports"}</h2>
      <p>
        {administrator
          ? "Open private evidence before recording an independent decision. Reports involving your own messages or submissions are excluded."
          : "Track your reports and moderation outcomes. Your report details are private to you and the review team."}
      </p>
      {error && <p role="alert">{error}</p>}
      {administrator && (
        <AdminFilterContent>
          <label>
            Queue
            <select
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setCursors([""]);
                setPage(0);
              }}
            >
              {[
                "attention",
                "all",
                "open",
                "reviewing",
                "dismissed",
                "removed",
              ].map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          </label>
        </AdminFilterContent>
      )}
      {detail && (
        <article className="notice stack">
          <h3>Report {detail.status}</h3>
          {detail.category && <p>Reason: {detail.category}</p>}
          {detail.description && (
            <p style={{ whiteSpace: "pre-wrap" }}>{detail.description}</p>
          )}
          {detail.evidence_cleared_at && (
            <p>
              Personal report evidence was cleared following account closure.
            </p>
          )}
          {detail.outcome && <p>{detail.outcome}</p>}
          {administrator && (
            <>
              <h4>Reported message</h4>
              {detail.message ? (
                <blockquote style={{ whiteSpace: "pre-wrap" }}>
                  {detail.message.body}
                </blockquote>
              ) : (
                <p>Message evidence is no longer available.</p>
              )}
              {detail.reviews?.map((r: any) => (
                <div key={r.revision}>
                  <strong>{r.action}</strong>
                  <p style={{ whiteSpace: "pre-wrap" }}>
                    {r.internal_note || "Review note cleared."}
                  </p>
                </div>
              ))}
              {["open", "reviewing"].includes(detail.status) && (
                <form
                  key={`${detail.id}:${detail.revision}`}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (busy) return;
                    const f = new FormData(e.currentTarget);
                    setBusy(true);
                    setError("");
                    try {
                      await request(`${base}/${detail.id}/review`, "POST", {
                        revision: detail.revision,
                        action: f.get("action"),
                        internal_note: f.get("internal_note"),
                      });
                      setRevision((x) => x + 1);
                    } catch (e: any) {
                      setError(e.message);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <fieldset disabled={busy} className="stack">
                    <legend>Review decision</legend>
                    <label>
                      Action
                      <select name="action">
                        {detail.status === "open" && (
                          <option value="reviewing">Start review</option>
                        )}
                        <option value="dismissed">
                          Complete without removal
                        </option>
                        <option value="removed">Remove message</option>
                      </select>
                    </label>
                    <label>
                      Private review reason
                      <textarea
                        name="internal_note"
                        required
                        minLength={10}
                        maxLength={2000}
                      />
                    </label>
                    <p className="small">
                      The parties receive a generic outcome. This note stays
                      private. Removal hides the message from other
                      participants.
                    </p>
                    <button className="button" type="submit">
                      {busy ? "Saving…" : "Save decision"}
                    </button>
                  </fieldset>
                </form>
              )}
            </>
          )}
          <button
            className="text-link"
            disabled={busy}
            onClick={() => choose("")}
          >
            Close detail
          </button>
        </article>
      )}
      {!result ? (
        error ? null : (
          <p>Loading reports…</p>
        )
      ) : (
        <>
          {result.items.map((r: any) => (
            <div className="row between" key={r.id}>
              <span>
                {r.category || "Message moderation"} · {r.status} ·{" "}
                {new Date(r.created_at).toLocaleDateString()}
              </span>
              <button
                className="button secondary"
                disabled={busy}
                onClick={() => choose(r.id)}
              >
                View report
              </button>
            </div>
          ))}
          {!result.items.length && <p>No reports in this view.</p>}
          <div className="row">
            <button
              className="button secondary"
              disabled={page === 0 || busy}
              onClick={() => setPage((x) => x - 1)}
            >
              Previous
            </button>
            <button
              className="button secondary"
              disabled={!result.next_cursor || busy}
              onClick={() => {
                setCursors([...cursors.slice(0, page + 1), result.next_cursor]);
                setPage((x) => x + 1);
              }}
            >
              Next
            </button>
            <button
              className="text-link"
              disabled={busy}
              onClick={() => setRevision((x) => x + 1)}
            >
              Refresh
            </button>
          </div>
        </>
      )}
    </section>
  );
}
