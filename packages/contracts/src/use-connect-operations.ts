import { useEffect, useRef, useState } from "react";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useConnectOperations(
  request: Request,
  uuid: () => string,
  initialFilter = "attention",
) {
  const [filter, setFilter] = useState(
      adminQueueDefinitions.connect_accounts.filters.some(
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
      `/v1/admin/queues/connect_accounts?${new URLSearchParams({ filter, q: query, ...cursor })}`,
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
  async function act(row: any, action: string, reason: string, candidate = "") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const body = {
        action,
        reason: reason.trim(),
        expected_revision: row.revision,
        ...(action === "reconcile" ? { candidate_id: candidate.trim() } : {}),
      },
      signature = JSON.stringify([row.id, body]);
    if (attempt.current.signature !== signature)
      attempt.current = { signature, id: uuid() };
    try {
      const r = await request(`/v1/admin/connect-accounts/${row.id}`, "POST", {
        ...body,
        request_id: attempt.current.id,
      });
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

export function connectActions(row: any, now = Date.now()) {
  if (
    Date.parse(row.create_lease_until) > now ||
    Date.parse(row.sync_lease_until) > now
  )
    return [];
  if (!row.linked && row.create_started_at) return ["reconcile"];
  if (
    row.linked &&
    (row.sync_error || row.sync_attempts >= 6) &&
    row.retry_count < 3
  )
    return ["retry"];
  return [];
}
export const connectReasons = [
  ["transient_provider_failure", "Temporary provider failure resolved"],
  ["configuration_corrected", "Provider configuration corrected"],
] as const;
export function useConnectHistory(request: Request, id: string) {
  const [cursor, setCursor] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<any>(null);
  const key = JSON.stringify([id, cursor, revision]);
  useEffect(() => {
    let active = true;
    request(
      `/v1/admin/connect-accounts/${id}/history?${new URLSearchParams(cursor)}`,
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
  }, [request, id, key, cursor]);
  return {
    data: result?.key === key ? result.data : null,
    error: result?.key === key ? result.error : "",
    refresh: () => {
      setCursor({});
      setRevision((n) => n + 1);
    },
    page: (direction: string, value: string) =>
      setCursor({ [direction]: value }),
  };
}
