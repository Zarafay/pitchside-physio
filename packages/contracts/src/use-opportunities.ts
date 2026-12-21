import { useCallback, useEffect, useRef, useState } from "react";

export type OpportunityFilters = {
  q: string;
  county: string;
  sport: string;
  type: string;
  saved: boolean;
};
export type Opportunity = {
  id: string;
  title: string;
  sport: string;
  county: string;
  cover_type: string;
  starts_at: string;
  organisation_name?: string;
  budget?: number;
  profession: string;
  status: string;
  saved: boolean;
  is_owner: boolean;
};
type Page = { items: Opportunity[]; next_cursor: string | null };
type Request = (path: string, method?: string, body?: any) => Promise<any>;

/** Canonical server filtering with bounded pages and account-scoped state. */
export function useOpportunities(
  request: Request,
  identity: string | null,
  filters: OpportunityFilters,
) {
  const key = JSON.stringify([
    identity,
    filters.q,
    filters.county,
    filters.sport,
    filters.type,
    filters.saved,
  ]);
  const [history, setHistory] = useState<{ key: string; cursors: string[] }>({
    key,
    cursors: [],
  });
  const cursors = history.key === key ? history.cursors : [];
  const params = new URLSearchParams({
    q: filters.q,
    county: filters.county,
    sport: filters.sport,
    type: filters.type,
    saved: filters.saved ? "1" : "0",
  });
  if (cursors.at(-1)) params.set("cursor", cursors.at(-1)!);
  const path = "/v1/jobs/search?" + params.toString(),
    context = key + ":" + path;
  const current = useRef(context);
  current.current = context;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [result, setResult] = useState<{
    context: string;
    data: Page | null;
    error: string;
  } | null>(null);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState<{
    identity: string | null;
    ids: string[];
  }>({ identity, ids: [] });
  const inFlight = useRef(new Set<string>());
  const reload = useCallback(() => setRevision((v) => v + 1), []);
  useEffect(() => {
    let active = true;
    setResult((old) => (old?.context === context ? old : null));
    // Debounce server-side search; no filtering of a truncated client list.
    const timer = setTimeout(() => {
      void request(path)
        .then((data) => {
          if (active) setResult({ context, data, error: "" });
        })
        .catch((e: Error) => {
          if (active)
            setResult({
              context,
              data: null,
              error: e.message || "Could not load opportunities.",
            });
        });
    }, 180);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [request, path, context, revision]);
  const setSaved = async (id: string, value: boolean) => {
    if (!identity) throw Error("Sign in to save an opportunity.");
    const flight = `${identity}:${id}`,
      started = context;
    if (inFlight.current.has(flight)) return;
    inFlight.current.add(flight);
    setSaving((old) => ({
      identity,
      ids: [...(old.identity === identity ? old.ids : []), id],
    }));
    try {
      const response = await request(`/v1/jobs/${id}/save`, "PATCH", {
        saved: value,
      });
      if (alive.current && current.current === started) {
        setResult((old) =>
          old?.context === started && old.data
            ? {
                ...old,
                data: {
                  ...old.data,
                  items: old.data.items
                    .filter(
                      (j) => !filters.saved || j.id !== id || response.saved,
                    )
                    .map((j) =>
                      j.id === id ? { ...j, saved: response.saved } : j,
                    ),
                },
              }
            : old,
        );
        reload();
      }
    } catch (error) {
      if (alive.current && current.current === started) throw error;
    } finally {
      inFlight.current.delete(flight);
      if (alive.current)
        setSaving((old) =>
          old.identity === identity
            ? { ...old, ids: old.ids.filter((x) => x !== id) }
            : old,
        );
    }
  };
  const visible = result?.context === context ? result : null;
  return {
    items: visible?.data?.items ?? [],
    loading: !visible,
    error: visible?.error ?? "",
    hasNext: !!visible?.data?.next_cursor,
    hasPrevious: cursors.length > 0,
    page: cursors.length + 1,
    saving: saving.identity === identity ? saving.ids : [],
    setSaved,
    reload,
    next: () => {
      if (visible?.data?.next_cursor)
        setHistory({ key, cursors: [...cursors, visible.data.next_cursor] });
    },
    previous: () => setHistory({ key, cursors: cursors.slice(0, -1) }),
  };
}
