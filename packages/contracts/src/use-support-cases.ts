import { useEffect, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useSupportCases(
  request: Request,
  id: string,
  manager: boolean,
) {
  const [result, setResult] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [revision, setRevision] = useState(0),
    [query, setQuery] = useState({ q: "", filter: "all" }),
    [assigneeQuery, setAssigneeQuery] = useState(""),
    [assigneeCursor, setAssigneeCursor] = useState<Record<string, string>>({}),
    [assigneeResult, setAssigneeResult] = useState<any>(null),
    [assigneeError, setAssigneeError] = useState(""),
    [cursor, setCursor] = useState<Record<string, string>>({}),
    [historyCursor, setHistoryCursor] = useState<Record<string, string>>({});
  const params = new URLSearchParams({ ...query, ...cursor }).toString();
  const historyParams = new URLSearchParams(historyCursor).toString();
  const key = `${id}:${params}:${historyParams}:${revision}:${manager}`;
  useEffect(() => {
    let active = true;
    setError("");
    (async () => {
      const data = await request(
        id
          ? `/v1/support-cases/${encodeURIComponent(id)}`
          : `/v1/support-cases?${params}`,
      );
      const history = id
        ? await request(
            `/v1/support-cases/${encodeURIComponent(id)}/history?${historyParams}`,
          )
        : null;
      if (active) {
        if (data.reset_required) setCursor({});
        else if (history?.reset_required) setHistoryCursor({});
        else setResult({ key, data, history });
      }
    })().catch((e) => {
      if (active) setError(e.message);
    });
    return () => {
      active = false;
    };
  }, [request, id, params, historyParams, revision, manager, key]);
  const current = result?.key === key ? result : null;
  const assigneeParams = new URLSearchParams({
    q: assigneeQuery,
    ...assigneeCursor,
  }).toString();
  const canManage = !!current?.data.can_manage;
  const assigneeKey = `${id}:${assigneeParams}:${revision}:${canManage}`;
  useEffect(() => {
    if (!id || !canManage) return;
    let active = true;
    setAssigneeError("");
    request(`/v1/admin/support-assignees?${assigneeParams}`)
      .then((data) => {
        if (!active) return;
        if (data.reset_required) setAssigneeCursor({});
        else setAssigneeResult({ key: assigneeKey, data });
      })
      .catch((e) => {
        if (active) setAssigneeError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request, id, canManage, assigneeParams, assigneeKey]);
  const assigneePage =
    canManage && assigneeResult?.key === assigneeKey
      ? assigneeResult.data
      : null;
  async function change(value: any) {
    if (busy || !current?.data.can_manage) return false;
    setBusy(true);
    setError("");
    try {
      await request(`/v1/admin/support-cases/${id}`, "POST", {
        ...value,
        expected_version: current.data.version,
      });
      setHistoryCursor({});
      setRevision((n) => n + 1);
      return true;
    } catch (e: any) {
      setError(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  }
  return {
    data: current?.data,
    query,
    search: (q: string, filter: string) => {
      setQuery({ q: q.trim(), filter });
      setCursor({});
    },
    assignees: assigneePage?.items ?? [],
    assigneePage,
    assigneeError,
    searchAssignees: (q: string) => {
      setAssigneeQuery(q.trim());
      setAssigneeCursor({});
    },
    pageAssignees: (direction: "before" | "after", value: string) =>
      setAssigneeCursor({ [direction]: value }),
    history: current?.history,
    historyPage: (direction: "before" | "after", value: string) =>
      setHistoryCursor({ [direction]: value }),
    error,
    busy,
    change,
    refresh: () => setRevision((n) => n + 1),
    page: (direction: "before" | "after", value: string) =>
      setCursor({ [direction]: value }),
  };
}
