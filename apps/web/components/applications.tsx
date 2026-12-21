"use client";
import React, { useEffect, useState } from "react";
import Link from "next/link";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function MyApplications({ request }: { request: Request }) {
  const [data, setData] = useState<any>(null),
    [offset, setOffset] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setData(null);
    setError("");
    request(`/v1/applications?offset=${offset}`)
      .then((d) => {
        if (active) setData(d);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request, offset, revision]);
  async function withdraw(id: string) {
    setBusy(true);
    setError("");
    try {
      await request(`/v1/applications/${id}/status`, "POST", {
        status: "withdrawn",
      });
      setRevision((x) => x + 1);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="payer-page">
      <div className="page-heading">
        <p className="eyebrow green-text">YOUR NEXT ROLE</p>
        <h1>My applications</h1>
        <p>
          Track seasonal and yearly roles. Contracts and wages are agreed
          directly with the organisation.
        </p>
      </div>
      <button
        className="button secondary"
        disabled={busy}
        onClick={() => setRevision((x) => x + 1)}
      >
        Refresh applications
      </button>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {!data ? (
        <p>Loading applications…</p>
      ) : (
        <>
          <div className="application-list">
            {data.items.map((a: any) => (
              <article className="panel payer-panel" key={a.id}>
                <h2>{a.title}</h2>
                <p>
                  {a.county} · {a.cover_type} role
                </p>
                <p>
                  Application: <strong>{a.status}</strong> · Advert:{" "}
                  {a.job_status}
                </p>
                <p>
                  {a.rates} · {a.availability}
                </p>
                <p className="muted">{a.message}</p>
                <div className="row gap wrap">
                  {a.can_open ? (
                    <Link
                      className="button secondary"
                      href={`/jobs/${a.job_id}`}
                    >
                      View role
                    </Link>
                  ) : (
                    <p>This advert is no longer available.</p>
                  )}
                  {a.can_withdraw && (
                    <button
                      className="button secondary"
                      disabled={busy}
                      onClick={() => void withdraw(a.id)}
                    >
                      Withdraw application
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
          {!data.items.length && (
            <p>
              No applications on this page.{" "}
              <Link href="/jobs">Browse opportunities</Link>
            </p>
          )}
          <div className="row gap">
            <button
              className="button secondary"
              disabled={busy || offset === 0}
              onClick={() => setOffset((x) => Math.max(0, x - 25))}
            >
              Previous
            </button>
            <span>Page {offset / 25 + 1}</span>
            <button
              className="button secondary"
              disabled={busy || !data.has_more}
              onClick={() => setOffset((x) => x + 25)}
            >
              Next
            </button>
          </div>
        </>
      )}
    </div>
  );
}
