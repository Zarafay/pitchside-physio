"use client";
import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { AdminFilterContent } from "./admin-shell";
type API = (path: string, method?: string, body?: any) => Promise<any>;
export function BadgeAwardHistory({
  api,
  badges,
  busy,
  act,
}: {
  api: API;
  badges: any[];
  busy: boolean;
  act: (path: string, body: any, message: string) => Promise<unknown>;
}) {
  const params = useSearchParams(),
    router = useRouter();
  const page = Math.min(
    100000,
    Math.max(1, Math.floor(Number(params.get("award_page")) || 1)),
  );
  const q = (params.get("award_q") || "").slice(0, 100),
    state = ["active", "revoked", "blocked"].includes(
      params.get("award_state") || "",
    )
      ? params.get("award_state")!
      : "all",
    source = ["manual", "automatic"].includes(params.get("award_source") || "")
      ? params.get("award_source")!
      : "all";
  const badge = badges.some((b) => b.id === params.get("award_badge"))
    ? params.get("award_badge")!
    : "";
  const query = new URLSearchParams({
    page: String(page),
    q,
    state,
    source,
    ...(badge ? { badge } : {}),
  }).toString();
  const [loaded, setLoaded] = useState<{
    query: string;
    data: any;
    error: string;
  } | null>(null);
  useEffect(() => {
    let live = true;
    api(`/v1/admin/badge-awards?${query}`)
      .then((data) => {
        if (live) setLoaded({ query, data, error: "" });
      })
      .catch((e) => {
        if (live) setLoaded({ query, data: null, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [api, query]);
  const current = loaded?.query === query ? loaded : null;
  function navigate(values: Record<string, string>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(values)) {
      if (value && value !== "all") next.set("award_" + key, value);
      else next.delete("award_" + key);
    }
    router.push("/admin?" + next.toString(), { scroll: false });
  }
  const date = (v: string) =>
    new Date(v).toLocaleString("en-IE", { timeZone: "Europe/Dublin" });
  return (
    <section className="stack" aria-label="Badge award history">
      <AdminFilterContent>
        <form
          key={query}
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            navigate({
              ...(Object.fromEntries(new FormData(e.currentTarget)) as Record<
                string,
                string
              >),
              page: "1",
            });
          }}
        >
          <h3>Award history filters</h3>
          <label>
            Search award history
            <input
              name="q"
              defaultValue={q}
              maxLength={100}
              placeholder="Badge or account name"
            />
          </label>
          <label>
            Badge
            <select name="badge" defaultValue={badge}>
              <option value="">All badges</option>
              {badges.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Award status
            <select name="state" defaultValue={state}>
              <option value="all">All awards</option>
              <option value="active">Unrevoked awards</option>
              <option value="revoked">Revoked awards</option>
              <option value="blocked">Staff-blocked awards</option>
            </select>
          </label>
          <label>
            Award source
            <select name="source" defaultValue={source}>
              <option value="all">All sources</option>
              <option value="manual">Staff</option>
              <option value="automatic">Automatic</option>
            </select>
          </label>
          <button className="button">Apply filters</button>
        </form>
      </AdminFilterContent>
      <div className="row between wrap">
        <h2>Award history</h2>
        {(q || badge || state !== "all" || source !== "all") && (
          <button
            type="button"
            className="text-link"
            onClick={() =>
              navigate({
                q: "",
                badge: "",
                state: "all",
                source: "all",
                page: "1",
              })
            }
          >
            Clear award filters
          </button>
        )}
      </div>
      <p>
        Historical awards and their current revocation state. An unrevoked award
        may be hidden when its badge or account is inactive.
      </p>
      {current?.error && (
        <p role="alert" className="error-box">
          {current.error}
        </p>
      )}
      {!current && <p role="status">Loading award history…</p>}
      {current?.data && (
        <>
          <p role="status">
            {current.data.total} matching awards · Page {page} of{" "}
            {Math.max(1, Math.ceil(current.data.total / 25))}
          </p>
          {!current.data.items.length && <p>No awards match these filters.</p>}
          {current.data.items.map((a: any) => (
            <article className="panel padded stack" key={a.id}>
              <h3>
                {a.name} · {a.full_name}
              </h3>
              <p>
                {a.source === "automatic"
                  ? "Automatic award"
                  : `Staff award · ${a.actor_name || "Former administrator"}`}{" "}
                · {date(a.created_at)} (Ireland time)
                {a.rule_revision != null
                  ? ` · Rule revision ${a.rule_revision}`
                  : ""}
              </p>
              <p>{a.reason}</p>
              <div className="row wrap">
                <span className="badge">
                  {a.revoked_at ? "Revoked" : "Unrevoked"}
                </span>
                {!a.definition_active && (
                  <span className="badge">Definition inactive</span>
                )}
                {a.blocked_by_admin && (
                  <span className="badge">Automatic re-award blocked</span>
                )}
              </div>
              {a.revoked_at && (
                <div>
                  <p>Revoked {date(a.revoked_at)} (Ireland time)</p>
                  <p>
                    {a.revocation?.event === "badge.auto_revoked"
                      ? "Automatic revocation: eligibility conditions no longer met."
                      : a.revocation
                        ? `${a.revocation.actor_name || "Former administrator"}: ${a.revocation.reason || "Reason not recorded"}`
                        : "Historical revocation reason not recorded."}
                  </p>
                </div>
              )}
              <Link
                className="text-link"
                href={`/admin?tab=directory&account=${a.user_id}`}
              >
                Open account workspace
              </Link>
              {!a.revoked_at && (
                <form
                  className="row wrap"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act(
                      `/v1/admin/badge-awards/${a.id}/revoke`,
                      { reason: new FormData(e.currentTarget).get("reason") },
                      "Badge revoked.",
                    );
                  }}
                >
                  <label>
                    Revocation reason
                    <input
                      name="reason"
                      required
                      minLength={10}
                      maxLength={2000}
                    />
                  </label>
                  <button className="button secondary" disabled={busy}>
                    Revoke award & block automatic re-award
                  </button>
                </form>
              )}
            </article>
          ))}
          <nav className="row wrap" aria-label="Award history pages">
            <button
              type="button"
              className="button secondary"
              disabled={page === 1 || busy}
              onClick={() => navigate({ page: String(page - 1) })}
            >
              Previous awards
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={page * 25 >= current.data.total || busy}
              onClick={() => navigate({ page: String(page + 1) })}
            >
              Next awards
            </button>
          </nav>
        </>
      )}
    </section>
  );
}
