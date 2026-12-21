"use client";
import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
const money = (n: number) => `€${(n / 100).toFixed(2)}`;
export function RefundRequests({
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
        type="button"
        className="button secondary"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        {open ? "Hide refund requests" : "Manage refund requests"}
      </button>
      {open && (
        <RefundPanel key={bookingId} bookingId={bookingId} request={request} />
      )}
    </div>
  );
}
function RefundPanel({
  bookingId,
  request,
}: {
  bookingId: string;
  request: Request;
}) {
  const [revision, setRevision] = useState(0),
    [cursors, setCursors] = useState<Array<string | null>>([null]),
    [result, setResult] = useState<any>(null);
  const [amount, setAmount] = useState(""),
    [reason, setReason] = useState(""),
    [retryReasons, setRetryReasons] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [uncertain, setUncertain] = useState(false);
  const [candidates, setCandidates] = useState<Record<string, string>>({});
  const pending = useRef<any>(null),
    locked = useRef(false),
    active = useRef(true);
  const before = cursors.at(-1),
    path = `/v1/admin/bookings/${bookingId}/refund-requests${before ? `?before=${before}` : ""}`;
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    request(path)
      .then((data) => {
        if (live) setResult({ path, revision, data });
      })
      .catch((e) => {
        if (live) setResult({ path, revision, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [path, request, revision]);
  const data =
    result?.path === path && result?.revision === revision ? result.data : null;
  async function mutate(action: () => Promise<any>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (active.current) {
        pending.current = null;
        setUncertain(false);
        setAmount("");
        setReason("");
        setCursors([null]);
        setRevision((n) => n + 1);
        setNotice(
          "Instruction saved. Only verified provider updates confirm money returned. Cover and practitioner settlement remain under review.",
        );
      }
    } catch (e: any) {
      if (active.current) {
        setError(
          e.message ||
            "Response unavailable. Refresh and retry this same instruction.",
        );
        if ([400, 401, 403, 404, 409, 422].includes(e.status)) {
          pending.current = null;
          setUncertain(false);
          setRevision((n) => n + 1);
        } else setUncertain(!!pending.current);
      }
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }
  return (
    <section aria-label="Refund requests" className="stack">
      <h4>Refund requests</h4>
      <p>
        Request a full or partial refund of captured test funds. This does not
        cancel cover, resolve the case or settle the practitioner.
      </p>
      <button
        type="button"
        className="button secondary"
        disabled={busy}
        onClick={() => setRevision((n) => n + 1)}
      >
        Refresh refund status
      </button>
      {(error || result?.error) && <p role="alert">{error || result.error}</p>}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      {!data ? (
        <p role="status">Loading refund history…</p>
      ) : (
        <>
          <p>
            Captured amount remaining after verified refunds and
            provider-pending refunds:{" "}
            <strong>{money(data.refundable_amount)}</strong>
          </p>
          {!data.dispatch_enabled && (
            <p className="notice">
              Local queue only. Provider dispatch is disabled; saving an
              instruction will not contact Stripe.
            </p>
          )}
          {data.unavailable_reason && (
            <p className="notice">{data.unavailable_reason}</p>
          )}
          {(data.can_request || uncertain) && (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (!pending.current) {
                  if (!/^\d+(\.\d{1,2})?$/.test(amount.trim())) {
                    setError(
                      "Enter a euro amount with at most two decimal places.",
                    );
                    return;
                  }
                  const [euros, cents = ""] = amount.trim().split(".");
                  const minor =
                    Number(euros) * 100 + Number(cents.padEnd(2, "0"));
                  if (
                    !Number.isSafeInteger(minor) ||
                    minor <= 0 ||
                    minor > data.refundable_amount
                  ) {
                    setError(
                      "Enter an amount within the current refundable balance.",
                    );
                    return;
                  }
                  pending.current = {
                    request_id: crypto.randomUUID(),
                    amount: minor,
                    expected_remaining: data.refundable_amount,
                    reason: reason.trim(),
                  };
                }
                void mutate(() =>
                  request(
                    `/v1/admin/bookings/${bookingId}/refund-requests`,
                    "POST",
                    pending.current,
                  ),
                );
              }}
            >
              <label>
                Refund amount (€)
                <input
                  required
                  inputMode="decimal"
                  value={amount}
                  disabled={busy || uncertain}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </label>
              <label>
                Internal refund reason
                <textarea
                  required
                  minLength={10}
                  maxLength={2000}
                  value={reason}
                  disabled={busy || uncertain}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
              {uncertain && (
                <p role="alert">
                  The response was interrupted or rejected. Retry this exact
                  instruction; do not create another refund to work around it.
                </p>
              )}
              <button
                type="submit"
                className="button"
                disabled={busy || (!uncertain && reason.trim().length < 10)}
              >
                {busy
                  ? "Saving…"
                  : uncertain
                    ? "Retry same refund instruction"
                    : "Save test refund request"}
              </button>
            </form>
          )}
          {data.requests.map((r: any) => (
            <article key={r.id} className="panel padded stack">
              <strong>
                {money(r.amount)} · {r.status.replaceAll("_", " ")}
              </strong>
              <p className="small muted">
                {new Date(r.created_at).toLocaleString("en-IE", {
                  timeZone: "Europe/Dublin",
                })}{" "}
                · {r.attempts} dispatch attempt(s)
              </p>
              <p>{r.reason}</p>
              {r.provider_refund_id && (
                <p className="small muted" style={{ overflowWrap: "anywhere" }}>
                  {r.provider_refund_id}
                </p>
              )}
              {r.error && (
                <p className="notice">
                  {r.error.replaceAll("_", " ")}. Reconcile this instruction
                  before creating another refund.
                </p>
              )}
              {r.status === "submitted" && (
                <p>
                  Submitted to the provider. Waiting for a verified refund
                  update.
                </p>
              )}
              {r.status === "held" && (
                <>
                  {!r.provider_refund_id && (
                    <label>
                      Existing Stripe refund ID (optional; read-only
                      reconciliation)
                      <input
                        value={candidates[r.id] || ""}
                        disabled={busy}
                        placeholder="re_…"
                        onChange={(e) =>
                          setCandidates({
                            ...candidates,
                            [r.id]: e.target.value,
                          })
                        }
                      />
                    </label>
                  )}
                  <label>
                    Reason for safe retry
                    <textarea
                      minLength={10}
                      maxLength={2000}
                      value={retryReasons[r.id] || ""}
                      disabled={busy}
                      onChange={(e) =>
                        setRetryReasons({
                          ...retryReasons,
                          [r.id]: e.target.value,
                        })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={
                      busy || (retryReasons[r.id] || "").trim().length < 10
                    }
                    onClick={() =>
                      void mutate(() =>
                        request(
                          `/v1/admin/refund-requests/${r.id}/retry`,
                          "POST",
                          {
                            reason: retryReasons[r.id].trim(),
                            ...(candidates[r.id]?.trim()
                              ? { provider_refund_id: candidates[r.id].trim() }
                              : {}),
                          },
                        ),
                      )
                    }
                  >
                    Retry this held request
                  </button>
                </>
              )}
            </article>
          ))}
          {!data.requests.length && <p>No refund requests recorded.</p>}
          <div className="row gap">
            <button
              type="button"
              className="button secondary"
              disabled={busy || cursors.length === 1}
              onClick={() => setCursors((c) => c.slice(0, -1))}
            >
              Newer refund requests
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy || !data.next_cursor}
              onClick={() => setCursors((c) => [...c, data.next_cursor])}
            >
              Older refund requests
            </button>
          </div>
        </>
      )}
    </section>
  );
}
