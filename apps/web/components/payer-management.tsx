"use client";
import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
const when = (v: string) =>
  new Date(v).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
function usePayerData(path: string, request: Request) {
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const reload = useCallback(async () => {
    setError("");
    try {
      setData(await request(path));
    } catch (e: any) {
      setError(e.message);
    }
  }, [path, request]);
  useEffect(() => {
    let active = true;
    setData(null);
    setError("");
    request(path)
      .then((d) => {
        if (active) setData(d);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [path, request]);
  async function act(path: string, body: any) {
    setBusy(true);
    setError("");
    try {
      await request(path, "POST", body);
      await reload();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return { data, error, busy, act, reload };
}
export function PayerAssignment({
  jobId,
  request,
}: {
  jobId: string;
  request: Request;
}) {
  const { data, error, busy, act, reload } = usePayerData(
    `/v1/jobs/${jobId}/payer`,
    request,
  );
  const [selected, setSelected] = useState("");
  return (
    <section className="panel payer-panel" aria-label="Payment responsibility">
      <div className="panel-heading">
        <h2>Payment responsibility</h2>
        <button
          type="button"
          className="button secondary small-button"
          disabled={busy}
          onClick={() => {
            void reload();
          }}
        >
          Refresh
        </button>
      </div>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {!data ? (
        <p>Loading payer details…</p>
      ) : (
        <>
          <p>
            Current payer: <strong>{data.current_payer_name}</strong>
          </p>
          <p className="info-inline">
            {data.ready
              ? "Ready for quote selection."
              : "Resolve the pending request or obtain fresh acceptance before selecting a quote."}
          </p>
          <p className="small muted">
            The chosen team member must accept this fixture’s payment
            responsibility. Acceptance takes no payment. They separately review
            and pay the selected quote.
          </p>
          {data.can_propose && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void act(`/v1/jobs/${jobId}/payer-requests`, {
                  payer_id: selected,
                  job_version: data.job_version,
                });
              }}
            >
              <label htmlFor={`payer-${jobId}`}>Choose a team member</label>
              <select
                id={`payer-${jobId}`}
                required
                value={selected}
                onChange={(e) => setSelected(e.target.value)}
                disabled={busy}
              >
                <option value="">Select a member</option>
                {data.members.map((m: any) => (
                  <option key={m.user_id} value={m.user_id}>
                    {m.full_name} · {m.role}
                  </option>
                ))}
              </select>
              <button className="button" disabled={busy || !selected}>
                Request acceptance
              </button>
            </form>
          )}
          {data.requests.map((r: any) => (
            <article className="quote-card" key={r.id}>
              <div className="row between wrap">
                <strong>{r.full_name}</strong>
                <span className="badge">{r.status}</span>
              </div>
              <p className="small">
                Fixture version {r.job_version} · Expires {when(r.expires_at)}{" "}
                (Ireland)
              </p>
              {r.status === "pending" && data.can_propose && (
                <button
                  className="button secondary small-button"
                  disabled={busy}
                  onClick={() =>
                    void act(`/v1/payer-requests/${r.id}/cancel`, {})
                  }
                >
                  Cancel request
                </button>
              )}
            </article>
          ))}
          <Link href="/payment-requests">Review requests sent to you →</Link>
        </>
      )}
    </section>
  );
}
export function PaymentRequests({ request }: { request: Request }) {
  const { data, error, busy, act } = usePayerData(
    "/v1/payer-requests",
    request,
  );
  return (
    <div className="payer-page">
      <div className="page-heading">
        <h1>Payment requests</h1>
        <p>Review your club’s fixture before accepting responsibility.</p>
      </div>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {data === null ? (
        <p>Loading payment requests…</p>
      ) : !data.length ? (
        <section className="panel payer-panel">
          <h2>No payment requests</h2>
          <p>Requests from your team’s owner or manager will appear here.</p>
        </section>
      ) : (
        data.map((r: any) => (
          <article className="panel payer-panel" key={r.id}>
            <div className="row between wrap">
              <h2>{r.title}</h2>
              <span className="badge">
                {r.status === "pending" && !r.can_respond
                  ? "No longer actionable"
                  : r.status}
              </span>
            </div>
            <p>
              {r.organisation_name} · {r.sport}
            </p>
            <p>
              {r.venue}, {r.county}
            </p>
            <p>
              Fixture: {when(r.starts_at)} – {when(r.ends_at)}
              {r.end_estimated && " (estimated end)"}
              <br />
              Arrival: {when(r.arrival_at)}
              <br />
              Request expires: {when(r.expires_at)}
              <br />
              All times Ireland · Fixture version {r.job_version}
            </p>
            {!!r.budget && (
              <p>
                Advertised budget: €{(r.budget / 100).toFixed(2)}. The selected
                quote may differ.
              </p>
            )}
            <p>
              Accepting means you agree to review and pay the selected quote for
              this fixture. No payment is taken now. Quote selection and payment
              are separate steps.
            </p>
            {r.can_respond ? (
              <div className="row gap wrap">
                <button
                  className="button"
                  disabled={busy}
                  onClick={() =>
                    void act(`/v1/payer-requests/${r.id}/respond`, {
                      accept: true,
                      job_version: r.job_version,
                    })
                  }
                >
                  Accept responsibility
                </button>
                <button
                  className="button secondary"
                  disabled={busy}
                  onClick={() =>
                    void act(`/v1/payer-requests/${r.id}/respond`, {
                      accept: false,
                      job_version: r.job_version,
                    })
                  }
                >
                  Decline request
                </button>
              </div>
            ) : r.current_assignment ? (
              <Link href="/bookings">View bookings and payments →</Link>
            ) : (
              <p className="muted">
                A manager can send a fresh request if needed.
              </p>
            )}
          </article>
        ))
      )}
    </div>
  );
}
