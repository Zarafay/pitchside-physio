"use client";
import { AdminFilterContent } from "./admin-shell";
import { useState } from "react";
import Link from "next/link";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useGuestEmailOperations,
  guestEmailActions,
  guestEmailActionLabels,
} from "@pitchside/contracts/use-guest-email-operations";
import { supportDateTime } from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function GuestEmailOperations({ request }: { request: Request }) {
  const s = useGuestEmailOperations(request, () => crypto.randomUUID()),
    [q, setQ] = useState(""),
    [filter, setFilter] = useState("attention"),
    [notes, setNotes] = useState<Record<string, string>>({});
  return (
    <section className="enquiry-stack" aria-label="Guest email operations">
      <h2>Guest enquiry emails</h2>
      <p>
        Review verification-code and enquiry-update delivery. Uncertain
        acceptance stays held until exact local evidence matches or you close
        the review without resending.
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
            Search enquiry or delivery reference
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              maxLength={160}
            />
          </label>
          <label className="field">
            Email state
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              {adminQueueDefinitions.guest_email.filters.map(([v, t]) => (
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
      {!s.data && !s.error && <p>Loading guest emails…</p>}
      {s.data && (
        <p>
          {s.data.total} matching records · {s.data.items.length} shown · oldest
          first
        </p>
      )}
      {s.data?.items.length === 0 && (
        <p>
          No guest emails in this view. Change the filter or clear your search.
        </p>
      )}
      {s.data?.items.map((row: any) => (
        <article key={row.id} className="panel padded enquiry-stack">
          <h3>
            {row.kind === "verification"
              ? "Verification code"
              : "Enquiry update"}{" "}
            · {row.status}
          </h3>
          <p className="small" style={{ overflowWrap: "anywhere" }}>
            Delivery: {row.delivery_id}
          </p>
          <p>
            Created {supportDateTime(row.created_at)} · Expires{" "}
            {supportDateTime(row.expires_at)}
          </p>
          <p>
            {row.attempts} attempts in this cycle · {row.retry_count}/2 manual
            retries
          </p>
          {row.ops_closed_at && (
            <p>Review closed without resending. Delivery is not confirmed.</p>
          )}
          {row.ops_reconciled_at && (
            <p>
              Exact local capture confirmed{" "}
              {supportDateTime(row.ops_reconciled_at)}.
            </p>
          )}
          <Link
            className="button secondary"
            href={`/support-cases?id=${row.case_id}`}
          >
            Open enquiry
          </Link>
          {guestEmailActions(row).length > 0 && (
            <>
              <label className="field">
                Review reason
                <textarea
                  aria-label={`Review reason ${row.delivery_id}`}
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
                {guestEmailActions(row).map((action) => (
                  <button
                    key={action}
                    className="button secondary"
                    disabled={
                      s.busy || (notes[row.id] || "").trim().length < 10
                    }
                    onClick={() => void s.act(row, action, notes[row.id])}
                  >
                    {guestEmailActionLabels[action]}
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
