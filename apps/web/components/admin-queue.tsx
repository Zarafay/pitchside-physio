"use client";
import { AdminFilterContent } from "./admin-shell";
import { useEffect, useState, useCallback } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  adminQueueDefinitions,
  adminQueueNames,
  type AdminQueue,
} from "@pitchside/contracts/admin-queues";
export function useAdminQueue(
  tab: string,
  request: (path: string) => Promise<any>,
  enabled: boolean,
  workspacePath = "/admin",
) {
  const params = useSearchParams(),
    router = useRouter();
  const name = adminQueueNames.includes(tab as AdminQueue)
    ? (tab as AdminQueue)
    : null;
  const definition = name ? adminQueueDefinitions[name] : null;
  const filter = definition?.filters.some(
    ([key]) => key === params.get("filter"),
  )
    ? params.get("filter")!
    : (definition?.filters[0][0] ?? "all");
  const q = params.get("q") ?? "",
    after = params.get("after"),
    before = params.get("before");
  const path =
    enabled && name
      ? `/v1/admin/queues/${name}?${new URLSearchParams({ filter, q, ...(after ? { after } : {}), ...(before ? { before } : {}) })}`
      : null;
  const [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null);
  const key = `${path}:${revision}`;
  const navigate = useCallback(
    (query: Record<string, string>) =>
      router.replace(
        `${workspacePath}?${new URLSearchParams({ tab, ...query })}`,
      ),
    [router, tab, workspacePath],
  );
  useEffect(() => {
    if (!path) return;
    let active = true;
    request(path)
      .then((data) => {
        if (!active) return;
        if (data.reset_required) {
          navigate({ filter, q });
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
  }, [path, key, request, navigate, filter, q]);
  const reload = useCallback(async () => setRevision((n) => n + 1), []);
  const updateCaseReviewVersion = useCallback(
    (id: string, version: number) => {
      setResult((current: any) => {
        // A response from a previous queue/filter must not update this snapshot.
        if (name !== "cases" || current?.key !== key || !current.data)
          return current;
        const item = current.data.items.find((row: any) => row.id === id);
        if (!item || item.evidence_review_version === version) return current;
        return {
          ...current,
          data: {
            ...current.data,
            items: current.data.items.map((row: any) =>
              row.id === id
                ? { ...row, evidence_review_version: version }
                : row,
            ),
          },
        };
      });
    },
    [key, name],
  );
  return {
    definition,
    name,
    q,
    filter,
    data: result?.key === key ? result.data : null,
    error: result?.key === key ? result.error : null,
    loading: !!path && result?.key !== key,
    navigate,
    reload,
    updateCaseReviewVersion,
  };
}
type Queue = ReturnType<typeof useAdminQueue>;
export function AdminQueueNavigation({
  queue,
  busy = false,
}: {
  queue: Queue;
  busy?: boolean;
}) {
  const data = queue.data;
  return (
    <div className="row between wrap gap" aria-label="Queue pagination">
      <p className="small muted" role="status">
        {data
          ? `${data.total} matching records · ${data.items.length} shown · ${data.order === "oldest_first" ? "Oldest first" : "Newest first"}`
          : queue.loading
            ? "Loading queue…"
            : "Queue unavailable"}
      </p>
      <div className="row gap wrap">
        <button
          className="button secondary small-button"
          disabled={busy || queue.loading}
          onClick={() => queue.navigate({ filter: queue.filter, q: queue.q })}
        >
          First page
        </button>
        <button
          className="button secondary small-button"
          disabled={busy || queue.loading || !data?.previous_cursor}
          onClick={() =>
            queue.navigate({
              filter: queue.filter,
              q: queue.q,
              before: data.previous_cursor,
            })
          }
        >
          Previous page
        </button>
        <button
          className="button secondary small-button"
          disabled={busy || queue.loading || !data?.next_cursor}
          onClick={() =>
            queue.navigate({
              filter: queue.filter,
              q: queue.q,
              after: data.next_cursor,
            })
          }
        >
          Next page
        </button>
      </div>
    </div>
  );
}
export function AdminQueueControls({
  queue,
  busy = false,
}: {
  queue: Queue;
  busy?: boolean;
}) {
  if (!queue.definition) return null;
  return (
    <section
      className="panel padded stack"
      aria-label={`${queue.definition.label} controls`}
    >
      <AdminFilterContent
        onClear={() =>
          queue.navigate({ q: "", filter: queue.definition!.filters[0][0] })
        }
      >
        <form
          key={`${queue.name}:${queue.q}:${queue.filter}`}
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            queue.navigate({
              q: String(f.get("q") || "").trim(),
              filter: String(f.get("filter")),
            });
          }}
        >
          <div className="form-grid">
            <label className="field">
              <span>Search {queue.definition.label.toLowerCase()}</span>
              <input
                name="q"
                maxLength={160}
                defaultValue={queue.q}
                placeholder="Search text or record ID"
                disabled={busy}
              />
            </label>
            <label className="field">
              <span>Queue filter</span>
              <select name="filter" defaultValue={queue.filter} disabled={busy}>
                {queue.definition.filters.map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="row gap">
            <button className="button" disabled={busy}>
              Apply filters
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy || queue.loading}
              onClick={() => void queue.reload()}
            >
              Refresh queue
            </button>
          </div>
        </form>
      </AdminFilterContent>
      <p className="small muted">
        Queue counts reflect current records. Review actions refresh this page;
        newly arrived or changed items can be found with Refresh or First page.
      </p>
      <AdminQueueNavigation queue={queue} busy={busy} />
    </section>
  );
}
