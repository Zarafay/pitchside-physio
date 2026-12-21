"use client";
import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function PaymentCancellation({
  bookingId,
  request,
}: {
  bookingId: string;
  request: Request;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="stack">
      <button
        className="button secondary"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide expired checkout" : "Review expired checkout"}
      </button>
      {open && (
        <Panel key={bookingId} bookingId={bookingId} request={request} />
      )}
    </div>
  );
}
function Panel({
  bookingId,
  request,
}: {
  bookingId: string;
  request: Request;
}) {
  const [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null),
    [reason, setReason] = useState(""),
    [candidate, setCandidate] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const active = useRef(true),
    locked = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    request(`/v1/admin/bookings/${bookingId}/payment-cancellation`)
      .then((data) => {
        if (live) setResult({ revision, data });
      })
      .catch((e) => {
        if (live) setResult({ revision, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [bookingId, request, revision]);
  const data = result?.revision === revision ? result.data : null,
    r = data?.request;
  async function retry() {
    if (locked.current || !r) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await request(`/v1/admin/payment-cancellations/${r.id}/retry`, "POST", {
        revision: r.revision,
        reason: reason.trim(),
        ...(candidate.trim() ? { provider_intent_id: candidate.trim() } : {}),
      });
      if (active.current) {
        setReason("");
        setCandidate("");
      }
    } catch (e: any) {
      if (active.current)
        setError(e.message || "Response unavailable. Refresh before retrying.");
    } finally {
      locked.current = false;
      if (active.current) {
        setBusy(false);
        setRevision((n) => n + 1);
      }
    }
  }
  return (
    <section className="stack" aria-label="Expired checkout cancellation">
      <h4>Expired checkout cancellation</h4>
      <p>
        Cancel only the original unused payment for an expired reservation. A
        captured payment requires separate reconciliation; this action never
        creates a charge, refund or replacement booking.
      </p>
      <button
        type="button"
        className="button secondary"
        disabled={busy}
        onClick={() => setRevision((n) => n + 1)}
      >
        Refresh cancellation status
      </button>
      {(error || result?.error) && <p role="alert">{error || result.error}</p>}
      {!data ? (
        <p role="status">Loading cancellation status…</p>
      ) : (
        <>
          {!data.dispatch_enabled && (
            <p className="notice">
              Local queue only. Provider cancellation dispatch is disabled.
            </p>
          )}
          {!r ? (
            <p>No reservation-expiry cancellation recorded for this booking.</p>
          ) : (
            <article className="panel padded stack">
              <strong>
                {r.status === "canceled"
                  ? "Payment intent canceled"
                  : `Cancellation ${r.status}`}
              </strong>
              <p className="small muted">{r.attempts} dispatch attempt(s)</p>
              {r.provider_object_id && (
                <p style={{ overflowWrap: "anywhere" }}>
                  {r.provider_object_id}
                </p>
              )}
              {r.error && (
                <p className="notice">
                  {r.error.replaceAll("_", " ")}. Reconcile the original payment
                  before retrying.
                </p>
              )}
              {r.status === "canceled" && (
                <p>
                  Provider cancellation confirmed. The reservation remains
                  expired; no refund is implied.
                </p>
              )}
              {r.status === "held" && (
                <form
                  className="stack"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void retry();
                  }}
                >
                  {!r.provider_object_id && (
                    <label>
                      Original Stripe payment intent ID
                      <input
                        required
                        value={candidate}
                        pattern="pi_[A-Za-z0-9_]+"
                        placeholder="pi_…"
                        disabled={busy}
                        onChange={(e) => setCandidate(e.target.value)}
                      />
                    </label>
                  )}
                  <label>
                    Cancellation retry reason
                    <textarea
                      required
                      minLength={10}
                      maxLength={2000}
                      value={reason}
                      disabled={busy}
                      onChange={(e) => setReason(e.target.value)}
                    />
                  </label>
                  <button
                    className="button"
                    disabled={
                      busy ||
                      reason.trim().length < 10 ||
                      (!r.provider_object_id && !candidate.trim())
                    }
                  >
                    {busy ? "Saving…" : "Retry original cancellation"}
                  </button>
                </form>
              )}
            </article>
          )}
        </>
      )}
    </section>
  );
}
