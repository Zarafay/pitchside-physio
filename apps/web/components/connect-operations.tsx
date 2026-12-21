"use client";
import { AdminFilterContent } from "./admin-shell";
import { useState } from "react";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useConnectOperations,
  useConnectHistory,
  connectActions,
  connectReasons,
} from "@pitchside/contracts/use-connect-operations";
import { supportDateTime } from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
function History({ request, id }: { request: Request; id: string }) {
  const h = useConnectHistory(request, id);
  return (
    <section className="enquiry-stack" aria-label="Recovery history">
      <h4>Recovery history</h4>
      {h.error && <p role="alert">{h.error}</p>}
      {!h.data && !h.error && <p>Loading history…</p>}
      {h.data?.items.length === 0 && <p>No recovery actions recorded.</p>}
      {h.data?.items.map((e: any) => (
        <p key={e.id}>
          {supportDateTime(e.created_at)} · {e.outcome} ·{" "}
          {e.reason.replaceAll("_", " ")}
        </p>
      ))}
      {h.data?.reset_required && <p>History changed. Refresh history.</p>}
      <div className="row gap wrap">
        <button className="button secondary" onClick={h.refresh}>
          Refresh history
        </button>
        <button
          className="button secondary"
          disabled={!h.data?.previous_cursor}
          onClick={() => h.page("before", h.data.previous_cursor)}
        >
          Previous actions
        </button>
        <button
          className="button secondary"
          disabled={!h.data?.next_cursor}
          onClick={() => h.page("after", h.data.next_cursor)}
        >
          Next actions
        </button>
      </div>
    </section>
  );
}
export function ConnectOperations({ request }: { request: Request }) {
  const s = useConnectOperations(request, () => crypto.randomUUID());
  const [q, setQ] = useState(""),
    [filter, setFilter] = useState("attention"),
    [candidate, setCandidate] = useState<Record<string, string>>({}),
    [reason, setReason] = useState<Record<string, string>>({}),
    [history, setHistory] = useState<string | null>(null);
  return (
    <section className="enquiry-stack" aria-label="Payout account recovery">
      <h2>Payout accounts</h2>
      <p>
        Recover an unconfirmed setup or retry a failed provider refresh.
        Reconciliation checks the exact account’s platform and setup reference.
        It never creates another account or approves a payout.
      </p>
      <p className="small">
        Local sandbox · Provider reconciliation needs configured Stripe test
        credentials.
      </p>
      <AdminFilterContent>
        <form
          className="row gap wrap"
          onSubmit={(e) => {
            e.preventDefault();
            s.search(q, filter);
          }}
        >
          <label className="field">
            Name or local account reference
            <input
              value={q}
              maxLength={160}
              onChange={(e) => setQ(e.target.value)}
            />
          </label>
          <label className="field">
            Account state
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              {adminQueueDefinitions.connect_accounts.filters.map(([v, t]) => (
                <option key={v} value={v}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <button className="button" disabled={s.busy}>
            Search accounts
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={s.busy}
            onClick={s.refresh}
          >
            Refresh accounts
          </button>
        </form>
      </AdminFilterContent>
      {s.error && <p role="alert">{s.error}</p>}
      {s.notice && <p role="status">{s.notice}</p>}
      {!s.data && !s.error && <p>Loading payout accounts…</p>}
      {s.data && (
        <p>
          {s.data.total} matching accounts · {s.data.items.length} shown ·
          oldest first
        </p>
      )}
      {s.data?.items.length === 0 && (
        <p>
          No payout accounts in this view. Change the filter or clear your
          search.
        </p>
      )}
      {s.data?.items.map((a: any) => (
        <article key={a.id} className="panel padded enquiry-stack">
          <h3>
            {a.full_name} · {a.linked ? "Account linked" : "Setup unconfirmed"}
          </h3>
          <p className="small" style={{ overflowWrap: "anywhere" }}>
            Local reference: {a.id}
          </p>
          <p>
            {a.current
              ? `Provider status: ${a.state.replaceAll("_", " ")}`
              : "Provider status needs verification"}{" "}
            · Last checked{" "}
            {a.checked_at ? supportDateTime(a.checked_at) : "Not checked yet"}
          </p>
          <p>
            {a.sync_attempts}/6 automatic attempts · {a.retry_count}/3 manual
            retries
          </p>
          {(a.create_error || a.sync_error) && (
            <p>
              Review: {(a.create_error || a.sync_error).replaceAll("_", " ")}
            </p>
          )}
          {connectActions(a).includes("reconcile") && (
            <>
              <label className="field">
                Provider account reference
                <input
                  aria-label={`Provider account reference ${a.id}`}
                  value={candidate[a.id] || ""}
                  disabled={s.busy}
                  maxLength={128}
                  placeholder="acct_…"
                  autoComplete="off"
                  onChange={(e) =>
                    setCandidate((v) => ({ ...v, [a.id]: e.target.value }))
                  }
                />
              </label>
              <p className="small">
                Use the account found during provider dashboard review. The
                server must verify its original Pitchside setup reference before
                linking.
              </p>
              <button
                className="button"
                disabled={
                  s.busy || !/^acct_[A-Za-z0-9_]+$/.test(candidate[a.id] || "")
                }
                onClick={() => {
                  setHistory(null);
                  void s.act(
                    a,
                    "reconcile",
                    "provider_dashboard_review",
                    candidate[a.id],
                  );
                }}
              >
                Verify and link existing account
              </button>
            </>
          )}
          {connectActions(a).includes("retry") && (
            <>
              <label className="field">
                Retry reason
                <select
                  aria-label={`Retry reason ${a.id}`}
                  value={reason[a.id] || "transient_provider_failure"}
                  disabled={s.busy}
                  onChange={(e) =>
                    setReason((v) => ({ ...v, [a.id]: e.target.value }))
                  }
                >
                  {connectReasons.map(([v, t]) => (
                    <option key={v} value={v}>
                      {t}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="button"
                disabled={s.busy}
                onClick={() => {
                  setHistory(null);
                  void s.act(
                    a,
                    "retry",
                    reason[a.id] || "transient_provider_failure",
                  );
                }}
              >
                Retry provider refresh
              </button>
            </>
          )}
          <button
            className="button secondary"
            disabled={s.busy}
            onClick={() => setHistory(history === a.id ? null : a.id)}
          >
            {history === a.id
              ? "Hide recovery history"
              : "View recovery history"}
          </button>
          {history === a.id && <History request={request} id={a.id} />}
        </article>
      ))}
      {s.data?.reset_required && (
        <p>Results changed. Refresh accounts to return to the first page.</p>
      )}
      <div className="row gap wrap">
        <button
          className="button secondary"
          disabled={s.busy || !s.data?.previous_cursor}
          onClick={() => s.page("before", s.data.previous_cursor)}
        >
          Previous accounts
        </button>
        <button
          className="button secondary"
          disabled={s.busy || !s.data?.next_cursor}
          onClick={() => s.page("after", s.data.next_cursor)}
        >
          Next accounts
        </button>
      </div>
    </section>
  );
}
