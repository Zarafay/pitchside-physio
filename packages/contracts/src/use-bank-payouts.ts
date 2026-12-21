import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export function bankPayoutDirection(row: any, administrator = false) {
  if (row.amount == null) return "Awaiting provider verification";
  const account = administrator
    ? "practitioner's bank account"
    : "your bank account";
  return row.amount < 0
    ? `Bank debit · from ${account}`
    : `Payout · to ${account}`;
}
export function bankPayoutGuidance(row: any) {
  return row.amount < 0
    ? "This debit covers a negative balance with your payment provider. Review payout settings or contact support; a failed or canceled debit does not confirm that the balance has been resolved."
    : "Review your payout settings with the payment provider or contact support. No replacement payout has been sent.";
}
export function bankPayoutLabel(row: any) {
  if (!row.status) return "Awaiting provider check";
  const label: Record<string, string> = {
    pending: "Pending",
    in_transit: row.amount < 0 ? "Debit in progress" : "On its way",
    paid:
      row.amount < 0
        ? "Provider reports debit completed"
        : "Provider reports paid",
    failed: row.amount < 0 ? "Bank debit failed" : "Payout failed",
    canceled: "Canceled",
  };
  return `${label[row.status] ?? "Unknown status"}${row.current ? "" : " · check pending"}`;
}
export function bankPayoutAmount(row: any) {
  return row.amount == null
    ? "Amount awaiting verification"
    : new Intl.NumberFormat("en-IE", {
        style: "currency",
        currency: row.currency.toUpperCase(),
      }).format(row.amount / 100);
}
export function bankPayoutArrival(row: any) {
  if (row.arrival_date == null) return "Arrival awaiting verification";
  return new Date(Number(row.arrival_date) * 1000).toLocaleDateString("en-IE", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Europe/Dublin",
  });
}
export function bankPayoutArrivalLabel(row: any) {
  if (row.amount < 0) return "Provider debit date";
  if (row.status === "failed" || row.status === "canceled")
    return "Previous arrival estimate";
  if (row.status === "paid") return "Provider arrival date";
  return "Expected arrival";
}
export function useBankPayouts(request: Request, administrator = false) {
  const [scanMode, setScanMode] = useState(false);
  const [cursor, setCursor] = useState<Record<string, string>>({}),
    [filter, setFilter] = useState(administrator ? "attention" : "all"),
    [query, setQuery] = useState(""),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [actionError, setActionError] = useState("");
  const active = useRef(true),
    locked = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const key = JSON.stringify([
    administrator,
    scanMode,
    cursor,
    filter,
    query,
    revision,
  ]);
  useEffect(() => {
    let live = true;
    request(
      `${administrator ? (scanMode ? "/v1/admin/queues/bank_payout_scans" : "/v1/admin/queues/bank_payouts") : "/v1/bank-payouts"}?${new URLSearchParams({ ...cursor, filter, q: query })}`,
    )
      .then((data) => {
        if (live) setResult({ key, data });
      })
      .catch((e) => {
        if (live) setResult({ key, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [request, administrator, scanMode, key, cursor, filter, query]);
  async function retry(row: any) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      const r = await request(
        `/v1/admin/${scanMode ? "bank-payout-scans" : "bank-payouts"}/${row.id}/retry`,
        "POST",
        scanMode
          ? { expected_revision: String(row.revision) }
          : {
              expected_revision: row.revision,
              expected_generation: String(row.generation),
            },
      );
      if (active.current) {
        setNotice(r.message);
        setRevision((n) => n + 1);
      }
    } catch (e: any) {
      if (active.current) setActionError(e.message);
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }
  return {
    scanMode,
    toggleScans: () => {
      if (locked.current) return;
      setScanMode((x) => !x);
      setCursor({});
      setFilter("all");
      setActionError("");
      setNotice("");
    },
    data: result?.key === key ? result.data : null,
    error: actionError || (result?.key === key ? result.error : ""),
    busy,
    notice,
    filter,
    retry,
    refresh: () => {
      setCursor({});
      setRevision((n) => n + 1);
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
