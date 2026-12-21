"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowLeft, ChevronRight, History } from "lucide-react";
import { bulkActions, bulkOutcomes } from "@pitchside/contracts/admin-bulk";
type API = (path: string, method?: string, body?: any) => Promise<any>;
const when = (value: string) =>
  new Date(value).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
function useRecord(api: API, path: string, version: number) {
  const key = JSON.stringify([path, version]),
    [loaded, setLoaded] = useState<{
      key: string;
      api: API;
      data: any;
      error: string;
    } | null>(null);
  useEffect(() => {
    let active = true;
    api(path)
      .then((data) => {
        if (active) setLoaded({ key, api, data, error: "" });
      })
      .catch((e) => {
        if (active) setLoaded({ key, api, data: null, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [api, path, key]);
  return loaded?.key === key && loaded.api === api
    ? loaded
    : { data: null, error: "" };
}
export function AdminBulkHistory({ api }: { api: API }) {
  const params = useSearchParams(),
    router = useRouter();
  const scope = params.get("scope") === "mine" ? "mine" : "all",
    action = Object.hasOwn(bulkActions, params.get("action") || "")
      ? params.get("action")!
      : "all",
    page = Math.min(10000, Math.max(1, Number(params.get("page")) || 1));
  const actor = params.get("actor"),
    operation = params.get("operation");
  const query = new URLSearchParams({
    tab: "bulk_history",
    scope,
    action,
    page: String(Math.floor(page)),
  });
  const back = "/admin?" + query;
  if (actor && operation)
    return (
      <Detail
        key={`${actor}:${operation}`}
        api={api}
        actor={actor}
        operation={operation}
        back={back}
      />
    );
  return (
    <List
      key={query.toString()}
      api={api}
      scope={scope}
      action={action}
      page={Math.floor(page)}
      href={back}
      navigate={(scope, action, page) =>
        router.push(
          "/admin?" +
            new URLSearchParams({
              tab: "bulk_history",
              scope,
              action,
              page: String(page),
            }),
        )
      }
    />
  );
}
function List({
  api,
  scope,
  action,
  page,
  href,
  navigate,
}: {
  api: API;
  scope: string;
  action: string;
  page: number;
  href: string;
  navigate: (scope: string, action: string, page: number) => void;
}) {
  const [version, setVersion] = useState(0),
    [selectedScope, setScope] = useState(scope),
    [selectedAction, setAction] = useState(action);
  const { data, error } = useRecord(
    api,
    "/v1/admin/users/bulk-history?" +
      new URLSearchParams({ scope, action, page: String(page) }),
    version,
  );
  return (
    <div className="stack bulk-history">
      <form
        className="bulk-history-toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(selectedScope, selectedAction, 1);
        }}
      >
        <label>
          Performed by
          <select
            value={selectedScope}
            onChange={(e) => setScope(e.target.value)}
          >
            <option value="all">All administrators</option>
            <option value="mine">My actions</option>
          </select>
        </label>
        <label>
          Action
          <select
            value={selectedAction}
            onChange={(e) => setAction(e.target.value)}
          >
            <option value="all">All actions</option>
            {Object.entries(bulkActions).map(([key, title]) => (
              <option key={key} value={key}>
                {title}
              </option>
            ))}
          </select>
        </label>
        <button className="button">Apply filters</button>
        <button
          type="button"
          className="button secondary"
          onClick={() => setVersion((v) => v + 1)}
        >
          Refresh history
        </button>
      </form>
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      {!data && !error && <p role="status">Loading completed actions…</p>}
      {data?.items.length === 0 && (
        <section className="panel padded">
          <History size={26} />
          <h2>No completed actions match</h2>
          <p>
            Completed bulk actions appear here after they are saved. Refresh
            this history after a lost response before starting another action.
          </p>
          <Link href="/admin?tab=directory" className="button secondary">
            Open Users
          </Link>
        </section>
      )}
      {!!data?.items.length && (
        <>
          <p className="muted">
            {data.total} completed {data.total === 1 ? "action" : "actions"} ·
            Times in Ireland
          </p>
          <ol className="bulk-history-list">
            {data.items.map((r: any) => (
              <li key={`${r.actor_id}:${r.operation_id}`}>
                <Link
                  className="bulk-history-row"
                  href={`${href}&actor=${encodeURIComponent(r.actor_id)}&operation=${encodeURIComponent(r.operation_id)}`}
                >
                  <div>
                    <strong>
                      {bulkActions[r.action as keyof typeof bulkActions] ||
                        r.action}
                    </strong>
                    <small>{when(r.created_at)}</small>
                  </div>
                  <span>{r.actor_name}</span>
                  <span className="bulk-history-counts">
                    {r.changed} changed · {r.skipped} skipped
                  </span>
                  <ChevronRight size={18} />
                </Link>
              </li>
            ))}
          </ol>
        </>
      )}
      {data && (
        <nav className="bulk-history-toolbar" aria-label="Bulk history pages">
          <span>
            Page {data.page} of{" "}
            {Math.max(1, Math.ceil(data.total / data.page_size))}
          </span>
          <button
            className="button secondary"
            disabled={data.page <= 1}
            onClick={() => navigate(scope, action, data.page - 1)}
          >
            Previous
          </button>
          <button
            className="button secondary"
            disabled={data.page * data.page_size >= data.total}
            onClick={() => navigate(scope, action, data.page + 1)}
          >
            Next
          </button>
        </nav>
      )}
    </div>
  );
}
function Detail({
  api,
  actor,
  operation,
  back,
}: {
  api: API;
  actor: string;
  operation: string;
  back: string;
}) {
  const [version, setVersion] = useState(0),
    { data, error } = useRecord(
      api,
      `/v1/admin/users/bulk-history/${encodeURIComponent(actor)}/${encodeURIComponent(operation)}`,
      version,
    );
  return (
    <div className="stack bulk-history">
      <div className="bulk-history-toolbar">
        <Link href={back} className="button secondary">
          <ArrowLeft size={16} />
          Back to bulk history
        </Link>
        <button
          className="button secondary"
          onClick={() => setVersion((v) => v + 1)}
        >
          Refresh record
        </button>
      </div>
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      {!data && !error && <p role="status">Loading saved action…</p>}
      {data && (
        <>
          <section className="panel padded stack">
            <h2>
              {bulkActions[data.action as keyof typeof bulkActions] ||
                data.action}
            </h2>
            <p>
              {data.actor_name} · {when(data.created_at)} Ireland
            </p>
            <strong>
              {data.changed} changed · {data.skipped} skipped
            </strong>
            <div>
              <h3>Reason</h3>
              <p className="bulk-history-reason">
                {data.reason ||
                  "A reason was not saved with this earlier bulk record. Individual account history may contain the original notes."}
              </p>
            </div>
            <small className="muted">
              Action reference: {data.operation_id}
            </small>
          </section>
          <p>
            Recorded results show what this action changed. Current account
            access is shown separately and may have changed since.
          </p>
          <section
            className="panel bulk-history-results"
            aria-label="Saved account results"
          >
            {data.results.map((r: any) => (
              <article key={r.user_id}>
                <div>
                  <small>Account</small>
                  {r.account_name ? (
                    <Link
                      href={`/admin?tab=directory&account=${encodeURIComponent(r.user_id)}`}
                    >
                      {r.account_name}
                    </Link>
                  ) : (
                    <strong>Account no longer available</strong>
                  )}
                </div>
                <div>
                  <small>Recorded result</small>
                  <strong>{bulkOutcomes[r.outcome] || r.outcome}</strong>
                </div>
                <div>
                  <small>Current access</small>
                  <span>
                    {r.account_state
                      ? `${r.account_state} · ${r.verification_status.replaceAll("_", " ")}`
                      : "No current account"}
                  </span>
                </div>
              </article>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
