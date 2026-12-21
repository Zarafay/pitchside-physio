import { useEffect, useRef, useState } from "react";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function useTransfers(
  request: Request,
  uuid: () => string,
  initialFilter = "attention",
  initialQuery = "",
) {
  const [filter, setFilter] = useState(
      adminQueueDefinitions.transfers.filters.some(([x]) => x === initialFilter)
        ? initialFilter
        : "attention",
    ),
    [query, setQuery] = useState(initialQuery.slice(0, 160)),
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
      `/v1/admin/queues/transfers?${new URLSearchParams({ filter, q: query, ...cursor })}`,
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
  async function act(row: any, action: string, candidate = "") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const signature = JSON.stringify([
      row.id,
      row.transfer_id,
      row.revision,
      action,
      candidate.trim(),
    ]);
    if (attempt.current.signature !== signature)
      attempt.current = { signature, id: uuid() };
    try {
      const path =
        action === "authorize"
          ? `/v1/admin/bookings/${row.id}/transfer`
          : `/v1/admin/transfers/${row.transfer_id}`;
      const body =
        action === "authorize"
          ? { request_id: attempt.current.id, acknowledge: true }
          : {
              action,
              expected_revision: row.revision,
              ...(action === "reconcile"
                ? { candidate_id: candidate.trim() }
                : {}),
            };
      const response = await request(path, "POST", body);
      setNotice(
        response.status === "submitted"
          ? "Provider transfer verified. Bank payout is not confirmed."
          : response.status === "cancelled"
            ? "Unsent instruction cancelled. No transfer was submitted."
            : "Transfer instruction queued. Sandbox dispatch requires configured provider credentials.",
      );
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

export function transferActions(row: any, now = Date.now()) {
  if (Date.parse(row.lease_until) > now) return [];
  if (!row.transfer_id || row.status === "cancelled")
    return row.booking_status === "completed" && row.payout_status === "pending"
      ? ["authorize"]
      : [];
  if (["queued", "held"].includes(row.status) && !row.first_sent_at)
    return ["cancel"];
  if (row.status === "held" && row.first_sent_at) return ["reconcile"];
  return [];
}
export const transferActionLabel: Record<string, string> = {
  authorize: "Queue practitioner transfer",
  cancel: "Cancel unsent instruction",
  reconcile: "Verify existing transfer",
};
export const transferStateLabel: Record<string, string> = {
  queued: "Queued",
  verifying: "Checking eligibility",
  dispatching: "Awaiting provider response",
  submitted: "Transfer accepted · bank payout not confirmed",
  held: "Needs review",
  cancelled: "Cancelled before submission",
};

export function transferDisplayLabel(row: any) {
  if (row.amount_reversed > 0)
    return row.amount_reversed === row.amount
      ? "Transfer fully reversed · support review"
      : "Transfer partly reversed · support review";
  return transferStateLabel[row.status] || "Awaiting release review";
}
