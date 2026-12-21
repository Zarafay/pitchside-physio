"use client";
import { useState } from "react";
import { useEmailCapacity } from "@pitchside/contracts/use-email-capacity";
import {
  capacityStates,
  observerStates,
  capacityExplanation,
  capacityClasses,
} from "@pitchside/contracts/email-capacity-diagnostics";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import { supportDateTime } from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function EmailCapacity({ request }: { request: Request }) {
  const s = useEmailCapacity(request),
    [q, setQ] = useState(""),
    [filter, setFilter] = useState("all");
  return (
    <section className="enquiry-stack" aria-label="Shared email capacity">
      <h2>Email capacity</h2>
      <p>
        Authentication, essential updates and opportunity alerts share the
        sending allowance. These are read-only snapshots; refreshing never
        changes quota or sends an email.
      </p>
      <form
        className="row gap wrap"
        onSubmit={(e) => {
          e.preventDefault();
          s.search(q, filter);
        }}
      >
        <label className="field">
          Search reference or region
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            maxLength={160}
          />
        </label>
        <label className="field">
          Capacity state
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            {adminQueueDefinitions.email_capacity.filters.map(([v, t]) => (
              <option key={v} value={v}>
                {t}
              </option>
            ))}
          </select>
        </label>
        <button className="button" disabled={s.loading}>
          Search capacity
        </button>
        <button
          className="button secondary"
          type="button"
          onClick={s.refresh}
          disabled={s.loading}
        >
          Refresh capacity
        </button>
      </form>
      {s.error && <p role="alert">{s.error}</p>}
      {s.loading && <p>Loading capacity…</p>}
      {s.data?.items.length === 0 && (
        <p>
          No sending policies in this view. Local mail uses Mailpit; an empty
          list does not verify production capacity.
        </p>
      )}
      {s.data && (
        <p>
          {s.data.total} matching policies · {s.data.items.length} shown
        </p>
      )}
      {s.data?.items.map((r: any) => (
        <article key={r.id} className="panel padded enquiry-stack">
          <h3>
            {r.region} · {capacityStates[r.availability] || "Unknown state"}
          </h3>
          <p>{capacityExplanation(r)}</p>
          <p>Observer: {observerStates[r.observer_state] || "Unknown state"}</p>
          <p>
            Last successful check:{" "}
            {r.last_success_at
              ? supportDateTime(r.last_success_at)
              : "Not yet observed"}{" "}
            · Data expires: {supportDateTime(r.valid_until)}
          </p>
          <p>
            Effective limits: {r.effective_rate}/second · {r.effective_daily}/24
            hours
          </p>
          <p>
            Local charges: {r.local_daily} · Provider-reported usage:{" "}
            {r.provider_daily}. Conservative accounting may count the same send
            twice.
          </p>
          <div className="row gap wrap">
            {capacityClasses.map(([k, title]) => (
              <div className="panel padded" key={k}>
                <h4>{title}</h4>
                <p>{r[k + "_daily_remaining"]} daily headroom</p>
                <p>{r[k + "_rate_remaining"]} current rate headroom</p>
              </div>
            ))}
          </div>
          <p className="small">
            Headroom is shared, not additive. It cannot authorize a send while
            this policy is blocked.
          </p>
          <p className="small" style={{ overflowWrap: "anywhere" }}>
            Reference: {r.id}
          </p>
        </article>
      ))}
      <div className="row gap">
        <button
          className="button secondary"
          disabled={!s.data?.previous_cursor || s.loading}
          onClick={() => s.page("before", s.data.previous_cursor)}
        >
          Previous policies
        </button>
        <button
          className="button secondary"
          disabled={!s.data?.next_cursor || s.loading}
          onClick={() => s.page("after", s.data.next_cursor)}
        >
          Next policies
        </button>
      </div>
    </section>
  );
}
