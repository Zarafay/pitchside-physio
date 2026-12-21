"use client";
import { useEffect, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
const labels: Record<string, string> = {
  club_ownership: "Club ownerships to hand over",
  booking_obligations: "Booking/payment obligations",
  open_cases: "Open cases",
  assigned_support_cases: "Assigned support cases to resolve or hand over",
  payout_account_review: "Payout account reconciliation and closure review",
  open_requests: "Open cover requests",
  active_quotes: "Active quotes",
  active_applications: "Active applications",
  platform_admin: "Another active platform administrator required",
  assigned_fixture_payments: "Open requests assigned to you for payment",
  pending_payer_consents: "Pending payer consents",
  pending_ownership_consents: "Pending ownership transfers",
  provider_finance: "Provider payment/refund reviews",
};
export function AccountDeletion({ request }: { request: Request }) {
  const [data, setData] = useState<any>(null),
    [password, setPassword] = useState(""),
    [ack, setAck] = useState(false),
    [retain, setRetain] = useState(false),
    [confirmation, setConfirmation] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void request("/v1/me/deletion")
      .then((v) => {
        if (active) setData(v);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request]);
  async function act(kind: "request" | "cancel" | "refresh" | "confirm") {
    setBusy(true);
    setError("");
    try {
      if (kind === "confirm") {
        await request(`/v1/me/deletion/${data.request.id}/confirm`, "POST", {
          password,
          version: data.request.version,
          acknowledge_retention: retain,
          confirmation,
        });
        window.location.assign("/closure-submitted");
        return;
      }
      if (kind !== "refresh")
        await request(
          kind === "request"
            ? "/v1/me/deletion"
            : `/v1/me/deletion/${data.request.id}/cancel`,
          "POST",
          kind === "request" ? { password, acknowledge: ack } : { password },
        );
      setData(await request("/v1/me/deletion"));
      setAck(false);
      setRetain(false);
      setConfirmation("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPassword("");
      setBusy(false);
    }
  }
  const pending = data?.request && data.request.status !== "cancelled";
  const ready = data?.request?.status === "ready";
  return (
    <section
      className="panel padded narrow"
      aria-label="Account deletion request"
    >
      <h2>Account deletion</h2>
      <p>
        Request a review to delete your account. Outstanding club, booking and
        payment responsibilities must be resolved, and required retention
        reviewed. Your account stays open during review. No data is erased by
        submitting this request.
      </p>
      <p>
        Download your account export first if you need a copy. After review, you
        can confirm permanent account closure. Some records are retained;
        complete erasure and the final retention policy still require review.
      </p>
      {error && (
        <p className="error-box" role="alert">
          {error}
        </p>
      )}
      {data?.request && (
        <>
          <p role="status">
            Request status: <strong>{data.request.status}</strong>
          </p>
          {pending && (
            <p>
              Next review by{" "}
              {new Date(data.request.review_due_at).toLocaleDateString(
                "en-IE",
                { timeZone: "Europe/Dublin" },
              )}{" "}
              (Ireland). This is a review target, not a deletion date.
            </p>
          )}
          {pending && data.request.public_note && (
            <p>{data.request.public_note}</p>
          )}
        </>
      )}
      {data && (
        <>
          <h3>Current items for review</h3>
          {Object.entries(data.counts)
            .filter(([, n]) => Number(n) > 0)
            .map(([k, n]) => (
              <p key={k}>
                {labels[k] || k}: {String(n)}
              </p>
            ))}
          <p>
            Retention and erasure policy review is still required, including
            when no activity is outstanding.
          </p>
        </>
      )}
      <button
        className="button secondary"
        disabled={busy}
        onClick={() => void act("refresh")}
      >
        Refresh deletion status
      </button>
      <label className="field">
        Confirm password for deletion request
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
        />
      </label>
      {!pending && (
        <label className="preference">
          <input
            type="checkbox"
            checked={ack}
            onChange={(e) => setAck(e.target.checked)}
            disabled={busy}
          />
          I understand this requests a review and does not immediately erase my
          account.
        </label>
      )}
      {ready && (
        <div>
          <h3>Confirm permanent account closure</h3>
          <p>{data.closure_policy.notice}</p>
          <p>
            Confirmation available until{" "}
            {new Date(data.request.ready_until).toLocaleString("en-IE", {
              timeZone: "Europe/Dublin",
            })}{" "}
            (Ireland). New outstanding responsibilities can prevent closure.
          </p>
          <label className="preference">
            <input
              type="checkbox"
              checked={retain}
              onChange={(e) => setRetain(e.target.checked)}
              disabled={busy}
            />
            I understand access removal is permanent and the records described
            above will be retained.
          </label>
          <label className="field">
            Type CLOSE to confirm
            <input
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              autoComplete="off"
              disabled={busy}
            />
          </label>
          <button
            className="button"
            disabled={busy || !password || !retain || confirmation !== "CLOSE"}
            onClick={() => void act("confirm")}
          >
            Permanently close my account
          </button>
        </div>
      )}
      <button
        className="button secondary"
        disabled={busy || !password || (!pending && !ack)}
        onClick={() => void act(pending ? "cancel" : "request")}
      >
        {pending ? "Cancel deletion request" : "Request account deletion"}
      </button>
    </section>
  );
}
