"use client";
import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { AdminFilterContent } from "./admin-shell";

const metrics = {
  accounts: "New accounts",
  practitioners: "New practitioners",
  jobs: "Jobs created",
  bookings: "Booking requests",
};
type Metric = keyof typeof metrics;
const integer = (n: number) => n.toLocaleString("en-IE");
const percent = (n: number, total: number) =>
  total ? `${((n / total) * 100).toFixed(1)}%` : "—";
function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Dublin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}
function startDate(end: string, days: number) {
  const d = new Date(end + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - days + 1);
  return d.toISOString().slice(0, 10);
}
export function AdminAnalytics({
  api,
}: {
  api: (path: string) => Promise<any>;
}) {
  const [range, setRange] = useState(() => ({
    from: startDate(today(), 30),
    to: today(),
  }));
  const [query, setQuery] = useState(() =>
    new URLSearchParams(range).toString(),
  );
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [revision, setRevision] = useState(0);
  const [metric, setMetric] = useState<Metric>("jobs");
  const chartTitle = useId(),
    chartDescription = useId();
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    setData(null);
    api(`/v1/admin/analytics?${query}`)
      .then((d) => {
        if (live) setData(d);
      })
      .catch((e) => {
        if (live) setError(e.message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [api, query, revision]);
  const peak = data ? Math.max(1, ...data.daily.map((d: any) => d[metric])) : 1;
  const max = Math.ceil(peak / 2) * 2;
  const points = data?.daily
    .map(
      (d: any, i: number) =>
        `${42 + (i * 704) / Math.max(1, data.daily.length - 1)},${190 - (d[metric] / max) * 160}`,
    )
    .join(" ");
  function download() {
    if (!data) return;
    const keys = [
      "day",
      "accounts",
      "practitioners",
      "jobs",
      "fixtures",
      "adverts",
      "bookings",
    ];
    const csv = [
      keys.join(","),
      ...data.daily.map((d: any) => keys.map((k) => d[k]).join(",")),
    ].join("\r\n");
    const url = URL.createObjectURL(
      new Blob([csv], { type: "text/csv;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `pitchside-activity-${data.range.from}-${data.range.to}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <div className="admin-analytics stack">
      <AdminFilterContent>
        <form
          className="panel padded analytics-filter"
          onSubmit={(e) => {
            e.preventDefault();
            setQuery(new URLSearchParams(range).toString());
            setRevision((v) => v + 1);
          }}
        >
          <label>
            From
            <input
              type="date"
              required
              value={range.from}
              max={range.to}
              onChange={(e) => setRange({ ...range, from: e.target.value })}
            />
          </label>
          <label>
            To
            <input
              type="date"
              required
              value={range.to}
              min={range.from}
              max={today()}
              onChange={(e) => setRange({ ...range, to: e.target.value })}
            />
          </label>
          <button className="button" disabled={loading}>
            Update report
          </button>
          <div className="row wrap gap" aria-label="Date range shortcuts">
            {[7, 30, 90].map((days) => (
              <button
                className="button secondary"
                key={days}
                type="button"
                disabled={loading}
                onClick={() => {
                  const next = { from: startDate(today(), days), to: today() };
                  setRange(next);
                  setQuery(new URLSearchParams(next).toString());
                  setRevision((v) => v + 1);
                }}
              >
                Last {days} days
              </button>
            ))}
          </div>
        </form>
      </AdminFilterContent>
      {error && (
        <p role="alert" className="error-box">
          {error}{" "}
          <button
            className="text-link"
            onClick={() => setRevision((v) => v + 1)}
          >
            Retry report
          </button>
        </p>
      )}
      {loading && <p role="status">Loading marketplace report…</p>}
      {data && (
        <>
          <p className="small muted">
            {data.range.from} to {data.range.to} · Inclusive calendar dates in
            Europe/Dublin. Local preview includes synthetic test activity.
            Account roles reflect current profiles.
          </p>
          <div className="stats-grid">
            {Object.entries(metrics).map(([key, title]) => (
              <div className="stat-card" key={key}>
                <strong>{integer(data.totals[key])}</strong>
                <span>{title}</span>
              </div>
            ))}
          </div>
          <section className="panel padded stack">
            <div className="row between wrap gap">
              <div>
                <h2>Daily activity</h2>
                <p className="small muted">
                  {integer(data.totals.fixtures)} fixture jobs ·{" "}
                  {integer(data.totals.adverts)} adverts. Includes closed and
                  removed jobs; booking requests include unpaid reservations.
                </p>
              </div>
              <label>
                Chart metric
                <select
                  value={metric}
                  onChange={(e) => setMetric(e.target.value as Metric)}
                >
                  {Object.entries(metrics).map(([key, title]) => (
                    <option key={key} value={key}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <svg
              className="analytics-chart"
              viewBox="0 0 780 230"
              role="img"
              aria-labelledby={`${chartTitle} ${chartDescription}`}
            >
              <title id={chartTitle}>{metrics[metric]} per day</title>
              <desc id={chartDescription}>
                {data.totals[metric]} total across {data.daily.length} days.
                Exact daily values are in the table below.
              </desc>
              {[0, 0.5, 1].map((n) => (
                <g key={n}>
                  <line
                    x1="42"
                    x2="746"
                    y1={190 - n * 160}
                    y2={190 - n * 160}
                    stroke="#dce5dd"
                  />
                  <text
                    x="32"
                    y={195 - n * 160}
                    textAnchor="end"
                    fontSize="12"
                    fill="#59665e"
                  >
                    {Number((max * n).toFixed(1))}
                  </text>
                </g>
              ))}
              <polyline
                points={points}
                fill="none"
                stroke="#27624b"
                strokeWidth="3"
                strokeLinejoin="round"
              />
              {data.daily.length === 1 && (
                <circle
                  cx="42"
                  cy={190 - (data.daily[0][metric] / max) * 160}
                  r="5"
                  fill="#27624b"
                />
              )}
              <text x="42" y="218" fontSize="12" fill="#59665e">
                {data.range.from}
              </text>
              <text
                x="746"
                y="218"
                textAnchor="end"
                fontSize="12"
                fill="#59665e"
              >
                {data.range.to}
              </text>
            </svg>
            {data.totals[metric] === 0 && (
              <p>No {metrics[metric].toLowerCase()} recorded in this range.</p>
            )}
            <details>
              <summary>View daily numbers</summary>
              <div
                className="analytics-table-scroll"
                tabIndex={0}
                role="region"
                aria-label="Daily activity table"
              >
                <table>
                  <caption>Daily counts in Europe/Dublin</caption>
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      {Object.values(metrics).map((title) => (
                        <th key={title} scope="col">
                          {title}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.daily.map((d: any) => (
                      <tr key={d.day}>
                        <th scope="row">{d.day}</th>
                        {Object.keys(metrics).map((k) => (
                          <td key={k}>{integer(d[k])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
            <button className="button secondary" onClick={download}>
              Download daily CSV
            </button>
          </section>
          <div className="analytics-columns">
            <section className="panel padded stack">
              <h2>Fixture conversion</h2>
              <p className="small muted">
                Fixture jobs created in this range, evaluated now. Later quotes
                and payments count; a paid booking stays counted after
                cancellation or refund.
              </p>
              <dl className="analytics-funnel">
                {[
                  ["Fixture jobs", data.cohort.fixtures],
                  ["With at least one quote", data.cohort.with_quotes],
                  ["With a paid booking", data.cohort.with_paid_booking],
                ].map(([label, count]) => (
                  <div key={String(label)}>
                    <dt>{label}</dt>
                    <dd>
                      <strong>{integer(Number(count))}</strong>
                      <span>
                        {percent(Number(count), data.cohort.fixtures)}
                      </span>
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="small muted">
                This measures job outcomes, not visitor or signup conversion.
                New jobs need time to receive quotes.
              </p>
            </section>
            <section className="panel padded stack">
              <h2>Demand by county</h2>
              <p className="small muted">Jobs created in the selected range.</p>
              {data.counties.length ? (
                <ul className="analytics-counties">
                  {data.counties.map((c: any) => (
                    <li key={c.county}>
                      <div className="row between gap">
                        <strong>{c.county}</strong>
                        <span>{integer(c.jobs)} jobs</span>
                      </div>
                      <meter
                        min="0"
                        max={data.totals.jobs}
                        value={c.jobs}
                        aria-label={`${c.county} share of jobs`}
                      />
                      <span className="small muted">
                        {c.fixtures} fixtures · {c.adverts} adverts
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>No jobs recorded in this range.</p>
              )}
            </section>
          </div>
          <section className="panel padded stack">
            <h2>Marketplace now</h2>
            <p className="small muted">
              Current snapshot, independent of the selected dates. Updated{" "}
              {new Date(data.snapshot.as_of).toLocaleString("en-IE", {
                timeZone: "Europe/Dublin",
              })}{" "}
              Dublin time.
            </p>
            <div className="analytics-now">
              <Link href="/admin?tab=practitioners">
                <strong>{integer(data.snapshot.verified_practitioners)}</strong>{" "}
                Active verified practitioners
              </Link>
              <Link href="/admin?tab=jobs">
                <strong>{integer(data.snapshot.open_jobs)}</strong> Open jobs
              </Link>
              <Link href="/admin?tab=flags">
                <strong>{integer(data.snapshot.open_flags)}</strong> Open
                moderation flags
              </Link>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
