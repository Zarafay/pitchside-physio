"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import {
  adminHistoryDefinitions,
  adminHistorySections,
  type AdminHistorySection,
} from "@pitchside/contracts/admin-history";

const label = (s: string) => s.replaceAll("_", " ");
const date = (s: string) =>
  new Intl.DateTimeFormat("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
  }).format(new Date(s));

export function AdminAccountHistory({
  accountId,
  api,
}: {
  accountId: string;
  api: (path: string) => Promise<any>;
}) {
  const [section, setSection] = useState<AdminHistorySection>("jobs");
  const [query, setQuery] = useState({ q: "", filter: "all" });
  const [cursor, setCursor] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<any>(null);
  const path = `/v1/admin/users/${accountId}/history?${new URLSearchParams({ section, ...query, ...cursor })}`;
  const key = `${path}:${revision}`;
  const current = result?.key === key ? result : null;
  const data = current?.data;
  const loading = !current;
  const definition = adminHistoryDefinitions[section];
  useEffect(() => {
    let active = true;
    api(path)
      .then((data) => {
        if (!active) return;
        if (data.reset_required) {
          setCursor({});
          return;
        }
        setResult({ key, data });
      })
      .catch((e) => {
        if (active) setResult({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [path, key, api]);
  const navigation = (
    <div
      className="row between wrap gap"
      aria-label="Account history pagination"
    >
      <p className="small muted" role="status">
        {data
          ? `${data.total} matching records · ${data.items.length} shown · Newest first`
          : loading
            ? "Loading account records…"
            : "Account records unavailable"}
      </p>
      <div className="row wrap gap">
        <button
          className="button secondary small-button"
          disabled={loading}
          onClick={() => setCursor({})}
        >
          First page
        </button>
        <button
          className="button secondary small-button"
          disabled={loading || !data?.previous_cursor}
          onClick={() => setCursor({ before: data.previous_cursor })}
        >
          Previous page
        </button>
        <button
          className="button secondary small-button"
          disabled={loading || !data?.next_cursor}
          onClick={() => setCursor({ after: data.next_cursor })}
        >
          Next page
        </button>
      </div>
    </div>
  );
  return (
    <section
      className="stack"
      id={`account-history-${accountId}`}
      aria-label="Account records"
    >
      <h4>Account records</h4>
      <p className="small muted">
        Requests posted by this account, bookings they participate in, and their
        verification evidence. Use Refresh or First page to find newly added
        records.
      </p>
      <div className="row wrap gap" aria-label="Account history sections">
        {adminHistorySections.map((name) => (
          <button
            key={name}
            className={`button ${section === name ? "" : "secondary"} small-button`}
            aria-pressed={section === name}
            onClick={() => {
              setSection(name);
              setQuery({ q: "", filter: "all" });
              setCursor({});
            }}
          >
            {adminHistoryDefinitions[name].label}
            {data ? ` (${data.counts[name]})` : ""}
          </button>
        ))}
      </div>
      <form
        className="stack"
        key={`${section}:${query.q}:${query.filter}`}
        onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          setQuery({
            q: String(form.get("q") || "").trim(),
            filter: String(form.get("filter")),
          });
          setCursor({});
        }}
      >
        <div className="form-grid">
          <label className="field">
            <span>Search account {definition.label.toLowerCase()}</span>
            <input
              name="q"
              maxLength={160}
              defaultValue={query.q}
              placeholder="Search text or record ID"
            />
          </label>
          <label className="field">
            <span>History filter</span>
            <select name="filter" defaultValue={query.filter}>
              {definition.filters.map(([value, text]) => (
                <option key={value} value={value}>
                  {text}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="row wrap gap">
          <button className="button secondary small-button">
            Apply history filters
          </button>
          <button
            type="button"
            className="button secondary small-button"
            disabled={loading}
            onClick={() => setRevision((n) => n + 1)}
          >
            Refresh history
          </button>
        </div>
      </form>
      {navigation}
      {current?.error && (
        <p className="error" role="alert">
          {current.error}
        </p>
      )}
      {data?.items.length === 0 && (
        <p>No {definition.label.toLowerCase()} match these filters.</p>
      )}
      {data?.items.map((item: any) => (
        <div className="admin-item" key={item.id}>
          {section === "jobs" ? (
            <>
              {item.removed_at ? (
                <strong>{item.title}</strong>
              ) : (
                <Link href={`/jobs/${item.id}`}>{item.title}</Link>
              )}
              <p>
                {label(item.status)} · {label(item.cover_type)}
                {item.removed_at ? " · Removed by admin" : ""}
              </p>
            </>
          ) : section === "bookings" ? (
            <>
              <Link href={`/bookings/${item.id}`}>{item.title}</Link>
              <p>
                {label(item.status)} · Payment: {label(item.payment_status)} ·
                Payout: {label(item.payout_status)}
              </p>
              <p className="small">
                Account participation:{" "}
                {[
                  item.is_requester && "Requester",
                  item.is_practitioner && "Practitioner",
                  item.is_payer && "Payer",
                ]
                  .filter(Boolean)
                  .join(", ")}
              </p>
            </>
          ) : (
            <>
              <strong>{item.label}</strong>
              <p>
                {label(item.kind)} · {label(item.status)}
                {item.expires_at ? ` · Expires ${item.expires_at}` : ""}
              </p>
              {item.status === "expired" &&
                item.review_status === "approved" && (
                  <p className="small muted">
                    Approved evidence has passed its expiry date in Ireland.
                  </p>
                )}
            </>
          )}
          <p className="small muted">
            Created {date(item.created_at)} · {item.id}
          </p>
        </div>
      ))}
      {data && navigation}
      {data && (
        <div className="stack">
          <h4>Current club memberships</h4>
          <p className="small muted">
            Current membership only; past role changes remain in the audit
            history.
          </p>
          {data.organisations.length ? (
            data.organisations.map((o: any) => (
              <p key={o.id}>
                {o.name} · {label(o.role)}
              </p>
            ))
          ) : (
            <p>No current club membership.</p>
          )}
        </div>
      )}
    </section>
  );
}
