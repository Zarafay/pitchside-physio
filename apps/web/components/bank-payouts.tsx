"use client";
import { AdminFilterContent } from "./admin-shell";
import { useState } from "react";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useBankPayouts,
  bankPayoutLabel,
  bankPayoutAmount,
  bankPayoutDirection,
  bankPayoutGuidance,
  bankPayoutArrival,
  bankPayoutArrivalLabel,
} from "@pitchside/contracts/use-bank-payouts";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export function BankPayouts({
  request,
  administrator = false,
}: {
  request: Request;
  administrator?: boolean;
}) {
  const v = useBankPayouts(request, administrator),
    [q, setQ] = useState("");
  return (
    <section
      aria-label="Bank payouts"
      className="enquiry-stack"
      style={{ marginTop: 24 }}
    >
      <h2>Bank payouts</h2>
      <p>
        Track bank payouts and debits reported by the payment provider. These
        are separate from an individual booking’s transfer.
      </p>
      {administrator && (
        <button
          className="button secondary"
          disabled={v.busy}
          onClick={v.toggleScans}
        >
          {v.scanMode ? "View bank payouts" : "Check payout discovery"}
        </button>
      )}
      {v.scanMode && (
        <p>
          Discovery checks connected accounts for payouts whose callback was
          missed. A completed scan does not confirm bank arrival. Restarting a
          held scan only reads provider records.
        </p>
      )}
      {administrator && (
        <AdminFilterContent>
          <form
            className="row gap wrap"
            onSubmit={(e) => {
              e.preventDefault();
              v.search(q, v.filter);
            }}
          >
            <label className="field">
              Practitioner or payout reference
              <input
                value={q}
                maxLength={160}
                onChange={(e) => setQ(e.target.value)}
              />
            </label>
            <label className="field">
              Payout status
              <select
                value={v.filter}
                onChange={(e) => v.search(q, e.target.value)}
              >
                {adminQueueDefinitions[
                  v.scanMode ? "bank_payout_scans" : "bank_payouts"
                ].filters.map(([x, t]) => (
                  <option key={x} value={x}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
            <button className="button" disabled={v.busy}>
              Search payouts
            </button>
          </form>
        </AdminFilterContent>
      )}
      <button
        className="button secondary"
        onClick={v.refresh}
        disabled={v.busy}
      >
        Reload payouts
      </button>
      {v.error && (
        <p className="error" role="alert">
          {v.error}
        </p>
      )}
      {v.notice && <p role="status">{v.notice}</p>}
      {!v.data && !v.error && <p role="status">Loading bank payouts…</p>}
      {v.scanMode &&
        v.data?.items.map((b: any) => (
          <article className="panel padded" key={b.id}>
            <h3>{b.full_name}</h3>
            <strong>
              {b.attempts >= 6
                ? "Discovery needs attention"
                : b.in_progress
                  ? "Scanning payout history"
                  : b.last_completed_at
                    ? "Latest scan completed"
                    : "First scan queued"}
            </strong>
            <p>
              {b.pages} pages checked · {b.discovered} new payouts found in this
              scan
            </p>
            {b.last_completed_at && (
              <p>
                Last complete scan:{" "}
                {new Date(b.last_completed_at).toLocaleString("en-IE")}
              </p>
            )}
            {b.error_code && (
              <p className="notice">
                Provider discovery could not finish. Existing payouts remain
                available.
              </p>
            )}
            {b.attempts >= 6 && b.retry_count < 3 && (
              <button
                className="button secondary"
                disabled={v.busy}
                onClick={() => void v.retry(b)}
              >
                Restart discovery
              </button>
            )}
          </article>
        ))}
      {!v.scanMode &&
        v.data?.items.map((b: any) => (
          <article className="panel padded" key={b.id}>
            <p>{bankPayoutDirection(b, administrator)}</p>
            <h3>{bankPayoutAmount(b)}</h3>
            {administrator && <p>{b.full_name}</p>}
            <strong>{bankPayoutLabel(b)}</strong>
            <p>
              {bankPayoutArrivalLabel(b)}: {bankPayoutArrival(b)}
            </p>
            {b.checked_at && (
              <p className="small">
                Last checked: {new Date(b.checked_at).toLocaleString("en-IE")}
              </p>
            )}
            {(b.amount < 0 ||
              b.status === "failed" ||
              b.status === "canceled") && <p>{bankPayoutGuidance(b)}</p>}
            {b.sync_error && (
              <p className="notice">
                The latest provider check could not be completed. This is the
                last known status.
              </p>
            )}
            {administrator &&
              b.sync_error &&
              b.sync_attempts >= 6 &&
              b.retry_count < 3 && (
                <button
                  className="button secondary"
                  disabled={v.busy}
                  onClick={() => void v.retry(b)}
                >
                  Retry status check
                </button>
              )}
          </article>
        ))}
      {v.data && !v.data.items.length && (
        <p>
          No bank payouts match this view. A booking transfer alone does not
          confirm a bank payout.
        </p>
      )}
      {v.data && (
        <div className="row gap">
          <button
            className="button secondary"
            disabled={v.busy || !v.data.previous_cursor}
            onClick={() => v.page("before", v.data.previous_cursor)}
          >
            Previous payouts
          </button>
          <button
            className="button secondary"
            disabled={v.busy || !v.data.next_cursor}
            onClick={() => v.page("after", v.data.next_cursor)}
          >
            Next payouts
          </button>
        </div>
      )}
    </section>
  );
}
