"use client";
import { AdminFilterContent } from "./admin-shell";
import { useState } from "react";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useAuthEmailOperations,
  authEmailActions,
  authEmailActionLabels,
  authEmailExplanation,
} from "@pitchside/contracts/use-auth-email-operations";
import { supportDateTime } from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function AuthEmailOperations({ request }: { request: Request }) {
  const s = useAuthEmailOperations(request, () => crypto.randomUUID()),
    [q, setQ] = useState(""),
    [filter, setFilter] = useState("attention"),
    [notes, setNotes] = useState<Record<string, string>>({});
  return (
    <section className="enquiry-stack" aria-label="Auth email operations">
      <h2>Auth emails</h2>
      <p>
        Review sign-in, verification and recovery emails. A queue check only
        advances a delayed group; it never bypasses capacity, expiry or
        credential checks. Failed or uncertain emails cannot be resent here.
      </p>
      <AdminFilterContent>
        <form
          className="row gap wrap"
          onSubmit={(e) => {
            e.preventDefault();
            s.search(q, filter);
          }}
        >
          <label className="field">
            Search job or delivery reference
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              maxLength={160}
            />
          </label>
          <label className="field">
            Email state
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              {adminQueueDefinitions.auth_email.filters.map(([v, t]) => (
                <option key={v} value={v}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <button className="button" disabled={s.busy}>
            Search emails
          </button>
          <button
            className="button secondary"
            type="button"
            disabled={s.busy}
            onClick={s.refresh}
          >
            Refresh emails
          </button>
        </form>
      </AdminFilterContent>
      {s.error && <p role="alert">{s.error}</p>}
      {s.notice && <p role="status">{s.notice}</p>}
      {!s.data && !s.error && <p>Loading Auth emails…</p>}
      {s.data && (
        <p>
          {s.data.total} matching records · {s.data.items.length} shown · oldest
          first
        </p>
      )}
      {s.data?.items.length === 0 && (
        <p>
          No Auth emails in this view. Change the filter or clear your search.
        </p>
      )}
      {s.data?.items.map((row: any) => (
        <article key={row.id} className="panel padded enquiry-stack">
          <h3>
            {row.action.replaceAll("_", " ")} ·{" "}
            {row.feedback_status || row.status}
          </h3>
          <p className="small" style={{ overflowWrap: "anywhere" }}>
            Delivery: {row.id}
          </p>
          <p>
            Created {supportDateTime(row.created_at)} · Expires{" "}
            {supportDateTime(row.expires_at)}
          </p>
          <p>
            {row.attempts}/6 attempts · {row.expedite_count}/2 earlier group
            checks
          </p>
          <p>{authEmailExplanation(row)}</p>
          <p className="small">
            Transport: {row.provider} · Recipient {row.ordinal + 1} · Group:{" "}
            {row.job_id}
          </p>
          <p className="small">
            Next check {supportDateTime(row.next_attempt_at)}
          </p>
          {authEmailActions(row).length > 0 && (
            <>
              <label className="field">
                Review reason (no codes or personal details)
                <textarea
                  aria-label={`Review reason (no codes or personal details) ${row.id}`}
                  value={notes[row.id] || ""}
                  maxLength={1000}
                  rows={3}
                  disabled={s.busy}
                  onChange={(e) =>
                    setNotes((n) => ({ ...n, [row.id]: e.target.value }))
                  }
                />
              </label>
              <div className="row gap wrap">
                {authEmailActions(row).map((action) => (
                  <button
                    key={action}
                    className="button secondary"
                    disabled={
                      s.busy || (notes[row.id] || "").trim().length < 10
                    }
                    onClick={() => void s.act(row, action, notes[row.id])}
                  >
                    {authEmailActionLabels[action]}
                  </button>
                ))}
              </div>
            </>
          )}
        </article>
      ))}
      {s.data?.reset_required && (
        <p>This page changed. Refresh emails to return to the first page.</p>
      )}
      <div className="row gap wrap">
        <button
          className="button secondary"
          disabled={s.busy || !s.data?.previous_cursor}
          onClick={() => s.page("before", s.data.previous_cursor)}
        >
          Previous emails
        </button>
        <button
          className="button secondary"
          disabled={s.busy || !s.data?.next_cursor}
          onClick={() => s.page("after", s.data.next_cursor)}
        >
          Next emails
        </button>
      </div>
    </section>
  );
}
