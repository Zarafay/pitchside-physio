import { useEffect, useRef, useState } from "react";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useGuestEmailOperations(
  request: Request,
  uuid: () => string,
  initialFilter = "attention",
) {
  const [filter, setFilter] = useState(
      adminQueueDefinitions.guest_email.filters.some(
        ([x]) => x === initialFilter,
      )
        ? initialFilter
        : "attention",
    ),
    [query, setQuery] = useState(""),
    [cursor, setCursor] = useState<Record<string, string>>({}),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [error, setError] = useState("");
  const lock = useRef(false),
    attempt = useRef({ signature: "", id: "" });
  const key = JSON.stringify([filter, query, cursor, revision]);
  const data = result?.key === key ? result.data : null,
    loadError = result?.key === key ? result.error : "";
  useEffect(() => {
    let active = true;
    request(
      `/v1/admin/queues/guest_email?${new URLSearchParams({ filter, q: query, ...cursor })}`,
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
  }, [request, filter, query, cursor, key]);
  async function act(row: any, action: string, reason: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const body = {
        action,
        reason: reason.trim(),
        expected_revision: row.revision,
      },
      signature = JSON.stringify([row.id, body]);
    if (attempt.current.signature !== signature)
      attempt.current = { signature, id: uuid() };
    try {
      const r = await request(
        `/v1/admin/guest-email/${row.kind}/${row.delivery_id}`,
        "POST",
        { ...body, request_id: attempt.current.id },
      );
      setNotice(r.message);
      setRevision((x) => x + 1);
    } catch (e: any) {
      setError(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return {
    data,
    filter,
    query,
    busy,
    notice,
    error: error || loadError,
    act,
    refresh: () => {
      setCursor({});
      setRevision((x) => x + 1);
    },
    search: (q: string, f: string) => {
      setQuery(q.trim());
      setFilter(f);
      setCursor({});
    },
    page: (direction: string, value: string) =>
      setCursor({ [direction]: value }),
  };
}
export function guestEmailActions(row: any) {
  if (row.ops_closed_at) return [];
  if (row.status === "ambiguous")
    return row.has_snapshot ? ["reconcile", "close"] : ["close"];
  if (row.status === "failed")
    return row.retry_count < 2 && Date.parse(row.expires_at) > Date.now()
      ? ["retry", "close"]
      : ["close"];
  return [];
}
export const guestEmailActionLabels: Record<string, string> = {
  reconcile: "Check local capture",
  retry: "Retry failed email",
  close: "Close review without resend",
};
