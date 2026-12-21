"use client";
import { AdminFilterContent } from "./admin-shell";
import { useState } from "react";
import Link from "next/link";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useTransfers,
  transferActions,
  transferActionLabel,
  transferDisplayLabel,
} from "@pitchside/contracts/use-transfers";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function Transfers({
  request,
  initialQuery = "",
}: {
  request: Request;
  initialQuery?: string;
}) {
  const initialFilter = initialQuery ? "all" : "attention";
  const r = useTransfers(
      request,
      () => crypto.randomUUID(),
      initialFilter,
      initialQuery,
    ),
    [q, setQ] = useState(initialQuery),
    [filter, setFilter] = useState(initialFilter),
    [candidate, setCandidate] = useState<Record<string, string>>({});
  return (
    <section className="enquiry-stack" aria-label="Practitioner transfers">
      <h2>Practitioner transfers</h2>
      <p>
        Release the agreed practitioner fee after completion and financial
        checks. An accepted transfer funds the practitioner’s connected account;
        it does not confirm a bank payout.
      </p>
      <p className="small">
        Local sandbox · Provider dispatch is disabled unless Stripe test
        transfers are configured.
      </p>
      <AdminFilterContent>
        <form
          className="row gap wrap"
          onSubmit={(e) => {
            e.preventDefault();
            r.search(q, filter);
          }}
        >
          <label className="field">
            Booking or practitioner
            <input
              value={q}
              maxLength={160}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
          <label className="field">
            Transfer state
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              {adminQueueDefinitions.transfers.filters.map(([v, t]) => (
                <option key={v} value={v}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <button className="button" disabled={r.busy}>
            Search transfers
          </button>
          <button
            type="button"
            className="button secondary"
            onClick={r.refresh}
            disabled={r.busy}
          >
            Refresh transfers
          </button>
        </form>
      </AdminFilterContent>
      {r.error && <p role="alert">{r.error}</p>}
      {r.notice && <p role="status">{r.notice}</p>}
      {!r.data && !r.error && <p>Loading transfers…</p>}
      {r.data && (
        <p>
          {r.data.total} matching bookings · {r.data.items.length} shown
        </p>
      )}
      {r.data?.items.length === 0 && (
        <p>
          No provider transfers in this view. Change the filter or clear your
          search.
        </p>
      )}
      {r.data?.items.map((a: any) => (
        <article key={a.id} className="panel padded enquiry-stack">
          <h3>{a.title}</h3>
          <p>
            {a.full_name} · €{(a.fee / 100).toFixed(2)}
          </p>
          <strong>{transferDisplayLabel({ ...a, amount: a.fee })}</strong>
          <p className="small" style={{ overflowWrap: "anywhere" }}>
            Booking: {a.id}
          </p>
          <Link className="button secondary" href={`/bookings/${a.id}`}>
            Open booking
          </Link>
          {a.amount_reversed > 0 && (
            <p>
              Reversed: €{(a.amount_reversed / 100).toFixed(2)} of €
              {(a.fee / 100).toFixed(2)}. Release is paused for review.
            </p>
          )}
          {a.error && <p>Review reason: {a.error.replaceAll("_", " ")}</p>}
          {a.transfer_id && (
            <p>
              {a.attempts}/6 provider attempts ·{" "}
              {a.amount_reversed > 0
                ? "Provider reversal recorded; no automatic replacement transfer."
                : a.status === "submitted"
                  ? "Provider acceptance verified; bank payout remains separate."
                  : a.first_sent_at
                    ? "Submission may have occurred; reconcile before further action."
                    : "No provider submission recorded."}
            </p>
          )}
          {transferActions(a).includes("reconcile") && (
            <label className="field">
              Provider transfer reference
              <input
                aria-label={`Provider transfer reference ${a.id}`}
                value={candidate[a.id] || ""}
                maxLength={128}
                autoComplete="off"
                placeholder="tr_…"
                onChange={(e) =>
                  setCandidate((v) => ({ ...v, [a.id]: e.target.value }))
                }
              />
            </label>
          )}
          {transferActions(a).map((action) => (
            <button
              key={action}
              className="button secondary"
              disabled={
                r.busy ||
                (action === "reconcile" &&
                  !/^tr_[A-Za-z0-9_]+$/.test(candidate[a.id] || ""))
              }
              onClick={() => void r.act(a, action, candidate[a.id] || "")}
            >
              {transferActionLabel[action]}
            </button>
          ))}
        </article>
      ))}
      {r.data?.reset_required && <p>Results changed. Refresh transfers.</p>}
      <div className="row gap">
        <button
          className="button secondary"
          disabled={r.busy || !r.data?.previous_cursor}
          onClick={() => r.page("before", r.data.previous_cursor)}
        >
          Previous transfers
        </button>
        <button
          className="button secondary"
          disabled={r.busy || !r.data?.next_cursor}
          onClick={() => r.page("after", r.data.next_cursor)}
        >
          Next transfers
        </button>
      </div>
    </section>
  );
}
