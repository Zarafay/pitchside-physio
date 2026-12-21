"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
export function AdminAccountSummary({
  id,
  api,
}: {
  id: string;
  api: (path: string) => Promise<any>;
}) {
  const [result, setResult] = useState<any>(null),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  useEffect(() => {
    let live = true;
    setResult(null);
    setError("");
    api(`/v1/admin/users/${id}/summary`)
      .then((d) => {
        if (live) setResult(d);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [id, api, retry]);
  if (error)
    return (
      <div role="alert">
        <p>{error}</p>
        <button
          className="button secondary"
          onClick={() => setRetry((r) => r + 1)}
        >
          Retry account overview
        </button>
      </div>
    );
  if (!result) return <p role="status">Loading account overview…</p>;
  const { profile: p, counts, rating, badges, organisations } = result;
  return (
    <section className="admin-account-overview" aria-label="Account overview">
      <h4>Account overview</h4>
      <p className="small muted">
        Joined{" "}
        {new Date(p.created_at).toLocaleDateString("en-IE", {
          timeZone: "Europe/Dublin",
        })}{" "}
        · {p.county} · {p.profession}
      </p>
      <dl className="admin-account-stats">
        {Object.entries({
          Requests: counts.jobs,
          Bookings: counts.bookings,
          Completed: counts.completed,
          Credentials: counts.credentials,
          "Open flags": counts.open_flags,
        }).map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{String(value)}</dd>
          </div>
        ))}
      </dl>
      {p.is_practitioner && (
        <>
          <p>
            <strong>{rating.average_rating ?? "No rating yet"}</strong> ·{" "}
            {rating.review_count} published reviews · {p.experience_years} years
            of experience
          </p>
          <p>Sports: {p.sports.join(", ") || "Not provided"}</p>
          <p>
            Preferred counties:{" "}
            {p.preferred_counties.join(", ") || "Not provided"}
          </p>
        </>
      )}
      {p.bio && <p className="account-bio">{p.bio}</p>}
      <div className="form-grid">
        <div>
          <h4>Recognition badges</h4>
          {badges.length ? (
            <ul>
              {badges.map((b: any) => (
                <li key={b.id}>
                  {b.name}{" "}
                  <span className="muted">
                    · {b.source === "automatic" ? "Automatic" : "Staff awarded"}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No active badges.</p>
          )}
        </div>
        <div>
          <h4>Clubs & teams</h4>
          {organisations.length ? (
            <ul>
              {organisations.map((o: any) => (
                <li key={o.id}>
                  <Link
                    className="text-link"
                    href={`/admin?tab=clubs&club=${o.id}`}
                  >
                    {o.name}
                  </Link>{" "}
                  · {o.role}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">No club memberships.</p>
          )}
        </div>
      </div>
      {(badges.length === 20 || organisations.length === 20) && (
        <p className="small muted">
          Overview shows up to 20 active badges and 20 club memberships.
        </p>
      )}
    </section>
  );
}
