"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { AdminFilterContent } from "./admin-shell";
type API = (path: string, method?: string, body?: any) => Promise<any>;
const date = (value: string) =>
  new Date(value).toLocaleString("en-IE", { timeZone: "Europe/Dublin" });
function FlagReview({
  flag,
  people,
  api,
  refresh,
}: {
  flag: any;
  people: any[];
  api: API;
  refresh: (saved?: boolean) => void;
}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [history, setHistory] = useState<any[] | null>(null);
  async function act(e: React.FormEvent<HTMLFormElement>, resolve: boolean) {
    e.preventDefault();
    if (busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      await api(
        `/v1/admin/flags/${flag.id}/${resolve ? "resolve" : "review"}`,
        "POST",
        {
          version: flag.version,
          reason: String(form.get("reason")),
          ...(!resolve
            ? {
                assigned_to: form.get("assigned_to") || null,
                due_on: form.get("due_on") || null,
                severity: form.get("severity"),
              }
            : {}),
        },
      );
      refresh(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function loadHistory() {
    setBusy(true);
    setError("");
    try {
      setHistory(await api(`/v1/admin/flags/${flag.id}/history`));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack flag-review">
      {error && (
        <p className="error-box" role="alert">
          {error}{" "}
          <button className="text-link" onClick={() => refresh()}>
            Refresh flag
          </button>
        </p>
      )}
      {flag.state === "open" && (
        <>
          <form onSubmit={(e) => void act(e, false)}>
            <fieldset disabled={busy} className="stack">
              <h4>Review plan</h4>
              <div className="form-grid">
                <label>
                  Assigned administrator
                  <select
                    name="assigned_to"
                    defaultValue={flag.assigned_to || ""}
                  >
                    <option value="">Unassigned</option>
                    {flag.assigned_to &&
                      !people.some((p) => p.id === flag.assigned_to) && (
                        <option value={flag.assigned_to} disabled>
                          {flag.assignee_name || "Previous administrator"}{" "}
                          (unavailable)
                        </option>
                      )}
                    {people.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.full_name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Review by (Dublin date)
                  <input
                    type="date"
                    name="due_on"
                    defaultValue={flag.due_on || ""}
                  />
                  <span className="small muted">
                    Overdue after this calendar day ends in Ireland.
                  </span>
                </label>
                <label>
                  Severity
                  <select name="severity" defaultValue={flag.severity}>
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                  </select>
                </label>
              </div>
              <label>
                Reason for review plan
                <textarea
                  name="reason"
                  required
                  minLength={10}
                  maxLength={2000}
                />
              </label>
              <button className="button secondary">Save review plan</button>
            </fieldset>
          </form>
          <form onSubmit={(e) => void act(e, true)}>
            <fieldset disabled={busy} className="stack">
              <h4>Resolve flag</h4>
              <label>
                Resolution
                <textarea
                  name="reason"
                  required
                  minLength={10}
                  maxLength={2000}
                />
              </label>
              <button className="button">Resolve flag</button>
            </fieldset>
          </form>
        </>
      )}
      {flag.state === "resolved" && (
        <p>
          <strong>Resolution:</strong> {flag.resolution}
          <br />
          <span className="small muted">
            Resolved {date(flag.resolved_at)} Dublin time.
          </span>
        </p>
      )}
      <button
        className="text-link"
        disabled={busy}
        onClick={() => void loadHistory()}
      >
        {history ? "Refresh history" : "View review history"}
      </button>
      {history && (
        <div className="stack">
          <p className="small muted">
            Latest 50 decisions, newest first. Review plans and resolutions
            remain private to administrators.
          </p>
          {history.length === 0 ? (
            <p>No recorded decisions yet.</p>
          ) : (
            history.map((h) => (
              <article className="flag-history" key={h.id}>
                <strong>
                  {h.event === "moderation.flag_created"
                    ? "Flag created"
                    : h.event === "moderation.flag_resolved"
                      ? "Flag resolved"
                      : "Review plan updated"}
                </strong>
                <p className="small muted">
                  {h.actor_name || "Former administrator"} ·{" "}
                  {date(h.created_at)} Dublin time
                </p>
                {h.detail.reason && <p>{h.detail.reason}</p>}
                {h.event === "moderation.flag_review_planned" && (
                  <p>
                    {h.detail.assignee_name || "Unassigned"} ·{" "}
                    {h.detail.severity} ·{" "}
                    {h.detail.due_on
                      ? `Review by ${h.detail.due_on}`
                      : "No deadline"}
                  </p>
                )}
              </article>
            ))
          )}
        </div>
      )}
    </div>
  );
}
export function AdminFlags({ api }: { api: API }) {
  const params = useSearchParams(),
    flagId = params.get("flag");
  const [filters, setFilters] = useState({
    state: flagId ? "all" : "open",
    severity: "all",
    assignment: "all",
    due: "all",
    q: "",
  });
  const [page, setPage] = useState(1),
    [revision, setRevision] = useState(0),
    [data, setData] = useState<any>(null),
    [people, setPeople] = useState<any[]>([]),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  const query = new URLSearchParams({
    ...filters,
    page: String(page),
    ...(flagId ? { flag: flagId } : {}),
  }).toString();
  useEffect(() => {
    let live = true;
    setData(null);
    setError("");
    Promise.all([
      api(`/v1/admin/flags/queue?${query}`),
      api("/v1/admin/flags/assignees"),
    ])
      .then(([result, assignees]) => {
        if (live) {
          setData(result);
          setPeople(assignees);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [api, query, revision]);
  function refresh(saved = false) {
    setRevision((v) => v + 1);
    setMessage(saved ? "Review saved. Queue refreshed." : "");
  }
  async function create(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget,
      body = Object.fromEntries(new FormData(form));
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api("/v1/admin/flags", "POST", body);
      form.reset();
      setPage(1);
      setRevision((v) => v + 1);
      setMessage("Private flag created and audited.");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack admin-flags">
      <AdminFilterContent>
        <form
          key={JSON.stringify(filters)}
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            setFilters(
              Object.fromEntries(
                new FormData(e.currentTarget),
              ) as typeof filters,
            );
            setPage(1);
          }}
        >
          <label>
            Search flags
            <input
              name="q"
              defaultValue={filters.q}
              maxLength={160}
              placeholder="Subject, reason or flag ID"
            />
          </label>
          <label>
            Flag status
            <select name="state" defaultValue={filters.state}>
              <option value="open">Open</option>
              <option value="resolved">Resolved</option>
              <option value="all">All flags</option>
            </select>
          </label>
          <label>
            Severity
            <select name="severity" defaultValue={filters.severity}>
              <option value="all">All severities</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
          </label>
          <label>
            Assignment
            <select name="assignment" defaultValue={filters.assignment}>
              <option value="all">All assignments</option>
              <option value="mine">Assigned to me</option>
              <option value="unassigned">Unassigned</option>
              <option value="unavailable">Assignee unavailable</option>
            </select>
          </label>
          <label>
            Review deadline
            <select name="due" defaultValue={filters.due}>
              <option value="all">All deadlines</option>
              <option value="overdue">Overdue</option>
              <option value="today">Due today</option>
              <option value="none">No deadline</option>
            </select>
          </label>
          <button className="button">Apply filters</button>
        </form>
      </AdminFilterContent>
      <div className="panel padded stack">
        <h2>Moderation review queue</h2>
        <p>
          Private account and job reports. Assign an administrator, set a review
          deadline and record the decision. A flag does not suspend an account.
        </p>
        <div className="row gap wrap">
          <button
            className="button secondary"
            onClick={() => {
              setFilters({ ...filters, state: "open", assignment: "mine" });
              setPage(1);
            }}
          >
            My open flags
          </button>
          <button
            className="button secondary"
            onClick={() => {
              setFilters({ ...filters, state: "open", due: "overdue" });
              setPage(1);
            }}
          >
            Overdue flags
          </button>
          <button
            className="text-link"
            onClick={() => {
              setFilters({
                state: "open",
                severity: "all",
                assignment: "all",
                due: "all",
                q: "",
              });
              setPage(1);
              setRevision((v) => v + 1);
            }}
          >
            Reset filters
          </button>
        </div>
        {flagId && (
          <Link className="text-link" href="/admin?tab=flags">
            Back to all flags
          </Link>
        )}
      </div>
      <details
        className="panel padded"
        open={params.has("target") ? true : undefined}
      >
        <summary>Create a flag</summary>
        <form className="stack" onSubmit={(e) => void create(e)}>
          <fieldset disabled={busy} className="stack">
            <div className="form-grid">
              <label>
                Record type
                <select
                  name="kind"
                  defaultValue={params.get("kind") === "job" ? "job" : "user"}
                >
                  <option value="user">User</option>
                  <option value="job">Job</option>
                </select>
              </label>
              <label>
                Record ID
                <input
                  name="target"
                  defaultValue={params.get("target") || ""}
                  required
                  placeholder="User or job ID"
                />
              </label>
              <label>
                Severity
                <select name="severity">
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                </select>
              </label>
            </div>
            <label>
              Reason
              <textarea
                name="reason"
                required
                minLength={10}
                maxLength={2000}
              />
            </label>
            <button className="button">Create flag</button>
          </fieldset>
        </form>
      </details>
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="error-box">
          {error}{" "}
          <button
            className="text-link"
            onClick={() => setRevision((v) => v + 1)}
          >
            Retry queue
          </button>
        </p>
      )}
      {!data && !error && <p role="status">Loading review queue…</p>}
      {data && (
        <>
          <div className="row between wrap gap">
            <p>
              {data.total} matching flags · {filters.state} ·{" "}
              {filters.severity === "all" ? "all severities" : filters.severity}{" "}
              · {filters.assignment} ·{" "}
              {filters.due === "all" ? "all deadlines" : filters.due}
              {filters.q ? ` · Search: ${filters.q}` : ""}
            </p>
            <button
              className="text-link"
              onClick={() => setRevision((v) => v + 1)}
            >
              Refresh queue
            </button>
          </div>
          {data.items.length === 0 && (
            <div className="panel padded">
              <h3>No matching flags</h3>
              <p>
                Change the filters or create a flag for a record that needs
                review.
              </p>
            </div>
          )}
          {data.items.map((f: any) => (
            <article
              className="panel padded stack flag-card"
              key={`${f.id}:${f.version}`}
            >
              <div className="row between wrap gap">
                <h3>{f.subject || "Record unavailable"}</h3>
                <span className="badge">
                  {f.severity} · {f.state}
                </span>
              </div>
              <p>{f.reason}</p>
              <div className="row wrap gap">
                <span>
                  {f.assigned_to
                    ? f.assignee_name || "Former administrator"
                    : "Unassigned"}
                </span>
                {f.assigned_to && !f.assignee_available && (
                  <span className="badge">Assignee unavailable</span>
                )}
                <span className={f.overdue ? "badge amber" : "small muted"}>
                  {f.overdue ? "Overdue · " : ""}
                  {f.due_on ? `Review by ${f.due_on}` : "No deadline"}
                </span>
              </div>
              <p className="small muted">
                Created {date(f.created_at)} Dublin time
              </p>
              <div className="row gap wrap">
                <Link
                  className="text-link"
                  href={
                    f.user_id
                      ? `/admin?tab=directory&account=${f.user_id}`
                      : `/jobs/${f.job_id}`
                  }
                >
                  Open {f.user_id ? "account" : "job"}
                </Link>
                <Link
                  className="text-link"
                  href={`/admin?tab=flags&flag=${f.id}`}
                >
                  Open this flag
                </Link>
              </div>
              <details open={Boolean(flagId)}>
                <summary>
                  {f.state === "open"
                    ? "Review flag"
                    : "View decision & history"}
                </summary>
                <FlagReview
                  flag={f}
                  people={people}
                  api={api}
                  refresh={refresh}
                />
              </details>
            </article>
          ))}
          <nav className="row between wrap gap" aria-label="Flag pages">
            <button
              className="button secondary"
              disabled={data.page <= 1}
              onClick={() => setPage(data.page - 1)}
            >
              Previous page
            </button>
            <span>
              Page {data.page} of{" "}
              {Math.max(1, Math.ceil(data.total / data.page_size))}
            </span>
            <button
              className="button secondary"
              disabled={data.page * data.page_size >= data.total}
              onClick={() => setPage(data.page + 1)}
            >
              Next page
            </button>
          </nav>
        </>
      )}
    </div>
  );
}
