"use client";
import { useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function OwnershipHandover({
  org,
  request,
  refresh,
}: {
  org: any;
  request: Request;
  refresh: () => Promise<any>;
}) {
  const [target, setTarget] = useState(""),
    [password, setPassword] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const pending = org.ownership_requests?.some(
    (r: any) => r.status === "pending",
  );
  async function act(suffix: string, body: any) {
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/organisations/${org.id}/ownership${suffix}`,
        "POST",
        body,
      );
      await refresh();
      setTarget("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
      setPassword("");
    }
  }
  return (
    <section className="panel padded" aria-label="Ownership handover">
      <h3>Club ownership handover</h3>
      <p>
        The current owner proposes a handover to an existing teammate, who must
        accept. Both parties confirm their password. The outgoing owner stays a
        manager. Existing payment and job-completion responsibilities stay with
        their assigned people.
      </p>
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      {org.role === "owner" && !pending && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act("", { target_id: target, password });
          }}
        >
          <label className="field">
            New club owner
            <select
              required
              value={target}
              disabled={busy}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">Choose a teammate</option>
              {org.members
                .filter((m: any) => m.role !== "owner")
                .map((m: any) => (
                  <option key={m.user_id} value={m.user_id}>
                    {m.full_name} · {m.role}
                  </option>
                ))}
            </select>
          </label>
          <label className="field">
            Confirm your password
            <input
              type="password"
              autoComplete="current-password"
              required
              value={password}
              disabled={busy}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <p className="small muted">
            The request expires after 24 hours. You can cancel before
            acceptance.
          </p>
          <button
            className="button secondary"
            disabled={busy || !target || !password}
            type="submit"
          >
            Request ownership handover
          </button>
        </form>
      )}
      {org.ownership_requests?.map((r: any) => (
        <div className="panel padded" key={r.id}>
          <strong>
            {r.proposer_name} → {r.target_name}
          </strong>
          <p>
            Status: {r.status} · Expires{" "}
            {new Date(r.expires_at).toLocaleString("en-IE", {
              timeZone: "Europe/Dublin",
            })}{" "}
            (Ireland)
          </p>
          {r.status === "pending" && r.is_target && (
            <>
              {!r.can_accept && (
                <p>
                  This request is no longer actionable. Refresh to see its
                  updated status.
                </p>
              )}
              {r.can_accept && (
                <label className="field">
                  Confirm your password to accept
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    disabled={busy}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
              )}
              <div className="row gap">
                <button
                  className="button"
                  disabled={busy || !r.can_accept || !password}
                  onClick={() => void act(`/${r.id}/accept`, { password })}
                >
                  Accept club ownership
                </button>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void act(`/${r.id}/decline`, {})}
                >
                  Decline handover
                </button>
              </div>
            </>
          )}
          {r.can_cancel && (
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => void act(`/${r.id}/cancel`, {})}
            >
              Cancel handover
            </button>
          )}
        </div>
      ))}
      {org.role !== "owner" && !org.ownership_requests?.length && (
        <p>No ownership handovers for you.</p>
      )}
    </section>
  );
}
