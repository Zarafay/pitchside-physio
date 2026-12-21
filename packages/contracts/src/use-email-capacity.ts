import { useEffect, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useEmailCapacity(request: Request) {
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState("all"),
    [cursor, setCursor] = useState<Record<string, string>>({}),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null);
  const key = JSON.stringify([query, filter, cursor, revision]);
  useEffect(() => {
    let active = true;
    request(
      `/v1/admin/queues/email_capacity?${new URLSearchParams({ q: query, filter, ...cursor })}`,
    )
      .then((data) => {
        if (active) setResult({ key, data });
      })
      .catch((e) => {
        if (active) setResult({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [request, query, filter, cursor, key]);
  return {
    data: result?.key === key ? result.data : null,
    error: result?.key === key ? result.error : "",
    loading: result?.key !== key,
    filter,
    search: (q: string, f: string) => {
      setQuery(q.trim());
      setFilter(f);
      setCursor({});
      setRevision((x) => x + 1);
    },
    refresh: () => {
      setCursor({});
      setRevision((x) => x + 1);
    },
    page: (direction: string, value: string) =>
      setCursor({ [direction]: value }),
  };
}
