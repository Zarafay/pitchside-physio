"use client";
import { useEffect, useState } from "react";
// Preserve integer precision and do not assume every provider currency has two decimals.
function amount(value: string, currency: string) {
  if (currency !== "eur")
    return `${value} ${currency.toUpperCase()} minor units`;
  const n = BigInt(value),
    absolute = n < BigInt(0) ? -n : n;
  return `${n < BigInt(0) ? "−" : ""}€${(absolute / BigInt(100)).toLocaleString("en-IE")}.${String(absolute % BigInt(100)).padStart(2, "0")}`;
}
export function ProviderBalances({
  caseId,
  request,
}: {
  caseId: string;
  request: (path: string) => Promise<any>;
}) {
  const [open, setOpen] = useState(false),
    [cursor, setCursor] = useState(""),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null);
  const path = `/v1/admin/cases/${caseId}/provider-balances${cursor ? `?${cursor}` : ""}`,
    key = `${path}:${revision}`;
  useEffect(() => {
    if (!open) return;
    let active = true;
    request(path)
      .then((data) => {
        if (!active) return;
        if (data.reset_required) {
          setCursor("");
          return;
        }
        setResult({ key, data });
      })
      .catch((error) => {
        if (active) setResult({ key, error: error.message });
      });
    return () => {
      active = false;
    };
  }, [open, path, key, request]);
  const current = result?.key === key ? result : null,
    data = current?.data;
  return (
    <section aria-label="Provider balance journal">
      <button
        type="button"
        className="button secondary"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide" : "Review"} provider balance journal
      </button>
      {open && (
        <div className="notice">
          <h4>Recorded provider movements</h4>
          <p>
            Historical provider event evidence. Totals cover recorded entries
            only; a missing entry does not mean zero movement. Fees are signed;
            net equals gross minus fee. This journal does not confirm the
            current available balance or authorise a refund or payout.
          </p>
          {!current && <p role="status">Loading provider movements…</p>}
          {current?.error && <p role="alert">{current.error}</p>}
          <button
            type="button"
            className="text-link"
            onClick={() => setRevision((n) => n + 1)}
          >
            Refresh journal
          </button>
          {data && (
            <>
              {data.review_reason && (
                <p role="status">
                  Reconciliation review:{" "}
                  {data.review_reason.replaceAll("_", " ")}. This flag remains
                  until separately resolved.
                </p>
              )}
              {data.totals.map((t: any) => (
                <p key={t.currency}>
                  <strong>
                    {t.currency.toUpperCase()} · {t.entries} recorded entries
                  </strong>
                  <br />
                  Gross {amount(t.amount, t.currency)} · Fees{" "}
                  {amount(t.fee, t.currency)} · Net {amount(t.net, t.currency)}
                </p>
              ))}
              {!data.total && (
                <p>No provider balance evidence has been recorded.</p>
              )}
              <p>
                {data.total} movements · Up to {data.page_size} per page
              </p>
              {data.items.map((x: any) => (
                <article key={x.id}>
                  <strong>
                    {x.reporting_category === "dispute"
                      ? "Withdrawal"
                      : "Reinstatement"}
                  </strong>
                  <p>
                    {new Date(Number(x.provider_created) * 1000).toLocaleString(
                      "en-IE",
                      { timeZone: "Europe/Dublin" },
                    )}{" "}
                    (Ireland time)
                  </p>
                  <p>
                    Gross {amount(x.amount, x.currency)} · Fees{" "}
                    {amount(x.fee, x.currency)} · Net{" "}
                    {amount(x.net, x.currency)}
                  </p>
                  <p>
                    <code>{x.id}</code> · {x.observed_status} when first
                    observed
                  </p>
                </article>
              ))}
              <nav aria-label="Provider balance pages">
                <button
                  type="button"
                  disabled={!data.previous_cursor}
                  onClick={() =>
                    setCursor(
                      new URLSearchParams({
                        before: data.previous_cursor,
                      }).toString(),
                    )
                  }
                >
                  Previous movements
                </button>{" "}
                <button
                  type="button"
                  disabled={!data.next_cursor}
                  onClick={() =>
                    setCursor(
                      new URLSearchParams({
                        after: data.next_cursor,
                      }).toString(),
                    )
                  }
                >
                  Next movements
                </button>
              </nav>
            </>
          )}
        </div>
      )}
    </section>
  );
}
