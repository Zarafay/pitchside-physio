"use client";
import Link from "next/link";
import { bulkOutcomes } from "@pitchside/contracts/admin-bulk";
import { useEffect, useRef, useState } from "react";
export type SelectedAccount = { id: string; name: string };
export function AdminBulkUsers({
  selected,
  api,
  busy,
  setBusy,
  clear,
  onComplete,
}: {
  selected: SelectedAccount[];
  api: (path: string, method?: string, body?: any) => Promise<any>;
  busy: boolean;
  setBusy: (v: boolean) => void;
  clear: () => void;
  onComplete: () => void;
}) {
  const [action, setAction] = useState("flag"),
    [badgeId, setBadgeId] = useState(""),
    [severity, setSeverity] = useState("medium"),
    [reason, setReason] = useState(""),
    [reviewed, setReviewed] = useState(false);
  const [badges, setBadges] = useState<any[]>([]),
    [badgeError, setBadgeError] = useState(""),
    [badgeLoading, setBadgeLoading] = useState(false),
    [reload, setReload] = useState(0),
    [error, setError] = useState(""),
    [result, setResult] = useState<any>(null);
  const request = useRef<{ key: string; id: string } | null>(null);
  const fingerprint = JSON.stringify({
    action,
    badgeId,
    severity,
    reason,
    ids: selected.map((p) => p.id).sort(),
  });
  const current = result?.key === fingerprint ? result.data : null;
  const statusAction = action === "suspend" || action === "restore";
  const badgeAction = action === "award_badge" || action === "revoke_badge";
  useEffect(() => setReviewed(false), [fingerprint]);
  useEffect(() => {
    if (!badgeAction) return;
    let live = true;
    setBadgeLoading(true);
    setBadgeError("");
    api("/v1/admin/badges")
      .then((data) => {
        if (live) setBadges(data.badges);
      })
      .catch((e) => {
        if (live) setBadgeError(e.message);
      })
      .finally(() => {
        if (live) setBadgeLoading(false);
      });
    return () => {
      live = false;
    };
  }, [api, action, reload, badgeAction]);
  const available = badges.filter((b) => action === "revoke_badge" || b.active);
  async function apply() {
    if (busy || current || (statusAction && !reviewed)) return;
    setBusy(true);
    setError("");
    if (request.current?.key !== fingerprint)
      request.current = { key: fingerprint, id: crypto.randomUUID() };
    const body = {
      operation_id: request.current.id,
      user_ids: selected.map((p) => p.id),
      action,
      reason,
      ...(action === "flag"
        ? { severity }
        : badgeAction
          ? { badge_id: badgeId }
          : {}),
    };
    try {
      const data = await api("/v1/admin/users/bulk", "POST", body);
      setResult({ key: fingerprint, data });
      onComplete();
    } catch (e: any) {
      setError(
        e.message +
          " Retry without changing this form to safely check the same action.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="admin-bulk-panel" aria-label="Selected account actions">
      <div className="row between wrap gap">
        <h3>{selected.length} accounts selected</h3>
        <button className="text-link" disabled={busy} onClick={clear}>
          Clear selection
        </button>
      </div>
      <details>
        <summary>Review selected accounts</summary>
        <ul>
          {selected.map((p) => (
            <li key={p.id}>{p.name}</li>
          ))}
        </ul>
      </details>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void apply();
        }}
      >
        <fieldset disabled={busy} className="admin-bulk-fields">
          <div className="form-grid">
            <label>
              Bulk action
              <select
                value={action}
                onChange={(e) => setAction(e.target.value)}
              >
                <option value="flag">Add moderation flag</option>
                <option value="suspend">Suspend account access</option>
                <option value="restore">Restore suspended access</option>
                <option value="award_badge">Award recognition badge</option>
                <option value="revoke_badge">Revoke recognition badge</option>
              </select>
            </label>
            {action === "flag" ? (
              <label>
                Flag severity
                <select
                  value={severity}
                  onChange={(e) => setSeverity(e.target.value)}
                >
                  <option value="low">Low</option>
                  <option value="medium">Medium</option>
                  <option value="high">High</option>
                </select>
              </label>
            ) : badgeAction ? (
              <label>
                Recognition badge
                <select
                  value={badgeId}
                  required
                  onChange={(e) => setBadgeId(e.target.value)}
                  disabled={badgeLoading}
                >
                  <option value="">
                    {badgeLoading ? "Loading badges…" : "Choose a badge"}
                  </option>
                  {available.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} · {b.audience}
                      {b.active ? "" : " · inactive"}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
          {badgeError && badgeAction && (
            <p role="alert">
              {badgeError}{" "}
              <button
                type="button"
                className="text-link"
                onClick={() => setReload((r) => r + 1)}
              >
                Retry badges
              </button>
            </p>
          )}
          <label>
            Reason for bulk action
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              required
              minLength={10}
              maxLength={2000}
            />
          </label>
          <p className="small muted">
            {action === "suspend"
              ? "Suspension blocks account access and flags affected practitioner bookings for review. It does not cancel bookings or change payments. Your account, other administrators and closing accounts are skipped."
              : action === "restore"
                ? "Restores suspended accounts to pending verification. Existing credentials must pass their checks; no booking is automatically reinstated. Your account, other administrators and closing accounts are skipped."
                : action === "flag"
                  ? "Flags are private staff records. Adding a flag does not suspend an account."
                  : action === "award_badge"
                    ? "Only active, unsuspended accounts matching the badge audience receive it. Existing awards are skipped. A manual award clears a previous automatic-award block."
                    : "Active awards are removed and automatic re-awards are blocked. Accounts without this badge are skipped."}
          </p>
          {statusAction && (
            <label className="bulk-status-confirm">
              <input
                type="checkbox"
                checked={reviewed}
                onChange={(e) => setReviewed(e.target.checked)}
              />
              I have reviewed the selected accounts and the effect of this
              action.
            </label>
          )}
          <button
            className="button"
            disabled={
              busy ||
              Boolean(current) ||
              (statusAction && !reviewed) ||
              (badgeAction &&
                (badgeLoading ||
                  Boolean(badgeError) ||
                  !available.some((b) => b.id === badgeId)))
            }
          >
            {busy
              ? "Applying…"
              : current
                ? "Action completed"
                : `Apply to ${selected.length} selected accounts`}
          </button>
        </fieldset>
      </form>
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      {current && (
        <section
          className="admin-bulk-results"
          aria-label="Bulk action results"
        >
          <p role="status">
            <strong>
              {current.changed} changed · {current.skipped} skipped
            </strong>
          </p>
          <p>
            These results record this action. Account access may have changed
            since.
          </p>
          <Link
            href={`/admin?tab=bulk_history&actor=${current.actor_id}&operation=${current.operation_id}`}
            className="text-link"
          >
            Open saved action record
          </Link>
          <ul>
            {current.results.map((r: any) => (
              <li key={r.user_id}>
                <strong>
                  {selected.find((p) => p.id === r.user_id)?.name ?? "Account"}
                </strong>
                <span>{bulkOutcomes[r.outcome] ?? r.outcome}</span>
              </li>
            ))}
          </ul>
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => {
              request.current = null;
              setResult(null);
              setError("");
              setReason("");
            }}
          >
            Start another action
          </button>
        </section>
      )}
    </section>
  );
}
