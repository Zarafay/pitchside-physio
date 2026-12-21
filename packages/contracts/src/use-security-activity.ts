import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export type SecurityActivity = {
  id: string;
  created_at: string;
  status: "unreviewed" | "recognised" | "open" | "in_review" | "resolved";
  version: number;
  public_note: string | null;
};
export const securityActivityLabels = {
  unreviewed: "Needs your review",
  recognised: "Recognised by you",
  open: "Report received",
  in_review: "Administrator reviewing",
  resolved: "Review completed",
};
export function useSecurityActivity(request: Request) {
  const [page, setPage] = useState<{
    items: SecurityActivity[];
    next_cursor: string | null;
    previous_cursor: string | null;
    total: number;
  } | null>(null);
  const [query, setQuery] = useState(""),
    [refresh, setRefresh] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<{
    item: SecurityActivity;
    action: "recognise" | "report";
  } | null>(null);
  const running = useRef(false),
    active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    let alive = true;
    setPage(null);
    setError("");
    void request(`/v1/me/security-activity${query}`)
      .then((v) => {
        if (alive) {
          if (v.reset_required) setQuery("");
          else setPage(v);
        }
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [request, query, refresh]);
  async function confirm() {
    if (running.current || !selected) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/me/security-activity/${selected.item.id}/respond`,
        "POST",
        { action: selected.action, expected_version: selected.item.version },
      );
      if (active.current) {
        setSelected(null);
        setRefresh((n) => n + 1);
      }
    } catch (e: any) {
      if (active.current)
        setError(
          e.message +
            " Refresh activity to check the result; retrying the same response will not create a duplicate.",
        );
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  }
  return {
    page,
    error,
    busy,
    selected,
    confirm,
    select: (item: SecurityActivity, action: "recognise" | "report") => {
      if (!running.current) setSelected({ item, action });
    },
    cancel: () => {
      if (!running.current) setSelected(null);
    },
    refresh: () => {
      if (!running.current) {
        setSelected(null);
        setRefresh((n) => n + 1);
      }
    },
    navigate: (direction: "after" | "before", cursor: string) => {
      if (!running.current) {
        setSelected(null);
        setQuery(`?${direction}=${encodeURIComponent(cursor)}`);
      }
    },
  };
}
