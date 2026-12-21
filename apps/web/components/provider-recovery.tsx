"use client";
import { useEffect, useState } from "react";
export function ProviderRecovery({
  request,
  advert = false,
  refund = false,
  initialQuery = "",
}: {
  request: (path: string, method?: string, body?: any) => Promise<any>;
  advert?: boolean;
  refund?: boolean;
  initialQuery?: string;
}) {
  const base = refund
    ? "/v1/admin/advert-refund-recovery"
    : advert
      ? "/v1/admin/advert-recovery"
      : "/v1/admin/provider-recovery";
  const path =
    base +
    (advert && initialQuery ? `?q=${encodeURIComponent(initialQuery)}` : "");
  const title = refund
    ? "Advert refund recovery"
    : advert
      ? "Advert event recovery"
      : "Provider event recovery";
  const [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [reason, setReason] = useState("");
  useEffect(() => {
    let active = true;
    request(path)
      .then((data) => {
        if (active) setResult({ revision, request, path, data });
      })
      .catch((e) => {
        if (active) setResult({ revision, request, path, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [request, revision, path]);
  async function retry(id: string) {
    if (busy) return;
    setBusy(true);
    try {
      await request(`${base}/${id}/retry`, "POST", {
        reason,
      });
      setReason("");
      setRevision((n) => n + 1);
    } catch (e: any) {
      setResult({ revision, request, path, error: e.message });
    } finally {
      setBusy(false);
    }
  }
  const current =
    result?.revision === revision &&
    result?.request === request &&
    result?.path === path
      ? result
      : null;
  const when = (n: string) =>
    new Date(Number(n) * 1000).toLocaleString("en-IE", {
      timeZone: "Europe/Dublin",
    });
  return (
    <section className="panel padded" aria-label={title}>
      <h2>{title}</h2>
      <p>
        {advert
          ? refund
            ? "Check for missing advert refund updates. This never sends a refund."
            : "Check for missing advert payment updates."
          : "Check for missing payment, refund and dispute updates."}{" "}
        Recovery imports provider events; each event still needs processing. A
        completed scan does not confirm settlement or resolve held cases.
      </p>
      <button
        type="button"
        className="button secondary"
        disabled={busy}
        onClick={() => setRevision((n) => n + 1)}
      >
        Refresh recovery status
      </button>
      {!current && <p role="status">Loading recovery status…</p>}
      {current?.error && <p role="alert">{current.error}</p>}
      {current?.data && (
        <>
          <p className="notice">
            {current.data.enabled
              ? "Sandbox recovery enabled."
              : "Recovery disabled. Sandbox account configuration is required; queued retries will wait."}{" "}
            {advert && initialQuery ? "Linked scan." : "Latest 10 scans."} Times
            below are Ireland time.
          </p>
          {!current.data.runs.length && <p>No recovery scans recorded.</p>}
          {current.data.runs.map((r: any) => (
            <article className="notice" key={r.id}>
              <h3>
                {r.status === "succeeded"
                  ? "Scan imported"
                  : r.status.replaceAll("_", " ")}
              </h3>
              <p>
                {when(r.window_start)} to {when(r.window_end)} · {r.pages}{" "}
                {r.pages === 1 ? "page" : "pages"}· {r.events_seen}{" "}
                {r.events_seen === 1 ? "event" : "events"} checked
                {advert && ` · ${r.events_imported} advert receipts imported`}
              </p>
              {r.error && (
                <p>
                  {r.error.replaceAll("_", " ")}.{" "}
                  {r.status === "review"
                    ? "Coverage or account mismatch needs separate reconciliation; this control cannot clear it."
                    : "The checkpoint has not advanced past the failed page."}
                </p>
              )}
              {r.status === "failed" && (
                <>
                  <label>
                    Retry reason
                    <textarea
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      maxLength={1000}
                    />
                  </label>
                  <button
                    className="button secondary"
                    disabled={busy || reason.trim().length < 10}
                    onClick={() => retry(r.id)}
                  >
                    Queue recovery retry
                  </button>
                </>
              )}
            </article>
          ))}
        </>
      )}
    </section>
  );
}
