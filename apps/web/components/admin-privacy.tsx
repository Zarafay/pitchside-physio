"use client";
import { AdminFilterContent } from "./admin-shell";
import { useEffect, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function AdminPrivacy({ request }: { request: Request }) {
  const [filter, setFilter] = useState("active"),
    [page, setPage] = useState(1),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const path = `/v1/admin/deletion-requests?filter=${filter}&page=${page}`;
  useEffect(() => {
    let active = true;
    void request(path)
      .then((v) => {
        if (active) setResult({ path, data: v });
      })
      .catch((e) => {
        if (active) setResult({ path, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [path, revision, request]);
  const current = result?.path === path ? result : null;
  async function review(r: any, form: HTMLFormElement) {
    const f = new FormData(form);
    setBusy(true);
    setError("");
    try {
      await request(`/v1/admin/deletion-requests/${r.id}/review`, "POST", {
        version: r.version,
        status: f.get("status"),
        public_note: f.get("public_note"),
        internal_note: f.get("internal_note"),
        review_in_days: Number(f.get("days")),
        acknowledge_retention: f.get("retention") === "on",
      });
      setRevision((x) => x + 1);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function retry(r: any, form: HTMLFormElement) {
    setBusy(true);
    setError("");
    try {
      await request(`/v1/admin/deletion-requests/${r.id}/retry`, "POST", {
        reason: new FormData(form).get("reason"),
      });
      setRevision((x) => x + 1);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel padded">
      <h2>Privacy requests</h2>
      <p>
        Review deletion requests and current obligations. Marking a request
        ready lets the account holder confirm permanent closure with their
        password. Closure retains transaction, historical job/case, audit and
        backup records; the retention policy is provisional and complete erasure
        requires further review.
      </p>
      <AdminFilterContent>
        <label className="field">
          Privacy request filter
          <select
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="active">Active</option>
            <option value="overdue">Overdue review</option>
            <option value="cancelled">Cancelled</option>
            <option value="closed">Closed</option>
            <option value="all">All</option>
          </select>
        </label>
      </AdminFilterContent>
      <button
        className="button secondary"
        onClick={() => setRevision((x) => x + 1)}
        disabled={busy}
      >
        Refresh privacy requests
      </button>
      {(error || current?.error) && (
        <p role="alert" className="error-box">
          {error || current.error}
        </p>
      )}
      {!current && <p>Loading privacy requests…</p>}
      {current?.data?.items.map((r: any) => (
        <article key={`${r.id}:${r.version}`} className="admin-item">
          <h3>{r.full_name}</h3>
          <p>
            {r.email} · Status: {r.status}
          </p>
          <p>
            Review due{" "}
            {new Date(r.review_due_at).toLocaleString("en-IE", {
              timeZone: "Europe/Dublin",
            })}{" "}
            (Ireland)
          </p>
          {Object.entries(r.holds.counts)
            .filter(([, n]) => Number(n) > 0)
            .map(([k, n]) => (
              <p key={k}>
                {k.replaceAll("_", " ")}: {String(n)}
              </p>
            ))}
          {["requested", "reviewing", "held", "ready"].includes(r.status) && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void review(r, e.currentTarget);
              }}
            >
              <label className="field">
                Review decision
                <select
                  name="status"
                  defaultValue={
                    ["held", "ready"].includes(r.status)
                      ? r.status
                      : "reviewing"
                  }
                >
                  <option value="reviewing">Reviewing</option>
                  <option value="held">On hold</option>
                  <option value="ready">
                    Ready for account holder confirmation
                  </option>
                </select>
              </label>
              <label className="field">
                Message visible to account holder
                <textarea
                  name="public_note"
                  defaultValue={r.public_note}
                  required
                  minLength={5}
                  maxLength={500}
                />
              </label>
              <label className="field">
                Internal review note
                <textarea
                  name="internal_note"
                  defaultValue={r.internal_note}
                  required
                  minLength={5}
                  maxLength={2000}
                />
              </label>
              <label className="field">
                Review again in days
                <input
                  name="days"
                  type="number"
                  min={1}
                  max={30}
                  defaultValue={7}
                  required
                />
              </label>
              <label className="preference">
                <input type="checkbox" name="retention" />I acknowledge the
                provisional retained-record policy. Required when marking ready;
                this does not approve complete erasure.
              </label>
              <button className="button" disabled={busy}>
                Save privacy review
              </button>
            </form>
          )}
          {r.cleanup_status && (
            <div>
              <h4>Closure cleanup</h4>
              <p>
                Status: {r.cleanup_status} · Attempts: {r.cleanup_attempts}
              </p>
              {r.cleanup_error && (
                <p>Cleanup requires attention: {r.cleanup_error}</p>
              )}
              {r.retention_report?.notice && <p>{r.retention_report.notice}</p>}
              {r.retention_report?.guest_retention && (
                <div>
                  <p>{r.retention_report.guest_retention}</p>
                  <dl>
                    <dt>Guest reply texts removed</dt>
                    <dd>{r.retention_report.guest_reply_texts_removed}</dd>
                    <dt>Guest reply records retained</dt>
                    <dd>{r.retention_report.guest_reply_receipts}</dd>
                    <dt>Email recovery records retained</dt>
                    <dd>{r.retention_report.guest_email_review_receipts}</dd>
                  </dl>
                </div>
              )}
              {r.cleanup_status === "failed" && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void retry(r, e.currentTarget);
                  }}
                >
                  <label className="field">
                    Reason for retry
                    <textarea
                      name="reason"
                      required
                      minLength={10}
                      maxLength={500}
                    />
                  </label>
                  <button className="button" disabled={busy}>
                    Retry account cleanup
                  </button>
                </form>
              )}
            </div>
          )}
        </article>
      ))}
      {current?.data && (
        <>
          <p>
            {current.data.total} requests · Page {page}
          </p>
          <div className="row gap">
            <button
              className="button secondary"
              disabled={busy || page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              Previous privacy page
            </button>
            <button
              className="button secondary"
              disabled={busy || page * 20 >= current.data.total}
              onClick={() => setPage((p) => p + 1)}
            >
              Next privacy page
            </button>
          </div>
        </>
      )}
    </section>
  );
}
