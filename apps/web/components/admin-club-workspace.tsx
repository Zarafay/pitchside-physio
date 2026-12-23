"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  clubViews,
  clubStates,
  clubRoles,
  type ClubView,
} from "@pitchside/contracts/admin-clubs";
import { AdminFilterContent } from "./admin-shell";
type API = (path: string, method?: string, body?: any) => Promise<any>;
const label = (s: string) => s.replaceAll("_", " ");
const when = (s: string) =>
  !s
    ? "Not set"
    : new Date(s).toLocaleString("en-IE", {
        timeZone: "Europe/Dublin",
        dateStyle: "medium",
        timeStyle: "short",
      });
const account = (id: string, name: string) => (
  <Link className="text-link" href={`/admin?tab=directory&account=${id}`}>
    {name}
  </Link>
);
export function AdminClubWorkspace({ id, api }: { id: string; api: API }) {
  const params = useSearchParams(),
    router = useRouter();
  const view: ClubView = Object.hasOwn(clubViews, params.get("club_view") || "")
    ? (params.get("club_view") as ClubView)
    : "members";
  const q = (params.get("club_q") || "").slice(0, 120),
    state = clubStates[view].includes(params.get("club_state") || "")
      ? params.get("club_state")!
      : "all";
  const role =
    view === "members" && clubRoles.includes(params.get("club_role") as any)
      ? params.get("club_role")!
      : "all";
  const page = Math.min(
    10000,
    Math.max(1, Math.floor(Number(params.get("club_page")) || 1)),
  );
  const [version, setVersion] = useState(0),
    [loaded, setLoaded] = useState<{
      key: string;
      data: any;
      error: string;
    } | null>(null);
  const query = new URLSearchParams({
      view,
      q,
      state,
      role,
      page: String(page),
    }).toString(),
    key = JSON.stringify([id, query, version]);
  useEffect(() => {
    let live = true;
    api(`/v1/admin/clubs/${id}?${query}`)
      .then((data) => {
        if (live) setLoaded({ key, data, error: "" });
      })
      .catch((e) => {
        if (live) setLoaded({ key, data: null, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [id, query, key, api]);
  const current = loaded?.key === key ? loaded : null,
    data = current?.data;
  function url(values: Record<string, string>) {
    const next = new URLSearchParams(params.toString());
    next.set("tab", "clubs");
    next.set("club", id);
    for (const [key, value] of Object.entries(values)) {
      if (value && value !== "all") next.set("club_" + key, value);
      else next.delete("club_" + key);
    }
    return "/admin?" + next.toString();
  }
  return (
    <section className="admin-club-workspace" aria-label="Club workspace">
      <div className="row between wrap">
        <Link className="text-link" href="/admin?tab=clubs">
          ← All clubs & teams
        </Link>
        <button
          type="button"
          className="button secondary small-button"
          disabled={!current}
          onClick={() => setVersion((v) => v + 1)}
        >
          Refresh club
        </button>
      </div>
      <AdminFilterContent
        onClear={() =>
          router.push(url({ q: "", state: "all", role: "all", page: "1" }), {
            scroll: false,
          })
        }
      >
        <form
          className="stack"
          key={query}
          onSubmit={(e) => {
            e.preventDefault();
            router.push(
              url({
                ...(Object.fromEntries(new FormData(e.currentTarget)) as Record<
                  string,
                  string
                >),
                page: "1",
              }),
              { scroll: false },
            );
          }}
        >
          <h3>{clubViews[view]} filters</h3>
          <label>
            Search {clubViews[view].toLowerCase()}
            <input
              name="q"
              defaultValue={q}
              maxLength={120}
              placeholder={
                view === "members"
                  ? "Name or email"
                  : view === "invitations"
                    ? "Recipient email"
                    : "Title, sport or county"
              }
            />
          </label>
          <label>
            Status
            <select name="state" defaultValue={state}>
              {clubStates[view].map((s) => (
                <option key={s} value={s}>
                  {s === "all" ? "All statuses" : label(s)}
                </option>
              ))}
            </select>
          </label>
          {view === "members" && (
            <label>
              Member role
              <select name="role" defaultValue={role}>
                {clubRoles.map((r) => (
                  <option key={r} value={r}>
                    {r === "all" ? "All roles" : label(r)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className="button">Apply filters</button>
        </form>
      </AdminFilterContent>
      {current?.error && (
        <div className="error-box" role="alert">
          <p>{current.error}</p>
          <button
            type="button"
            className="button secondary"
            onClick={() => setVersion((v) => v + 1)}
          >
            Retry club
          </button>
        </div>
      )}
      {!current && <p role="status">Loading club workspace…</p>}
      {data && (
        <>
          <header className="panel padded">
            <div className="row between wrap">
              <h1>{data.club.name}</h1>
              <span className="badge">{data.club.county}</span>
            </div>
            <p>Joined {when(data.club.created_at)} · Ireland time</p>
            {!data.counts.available_owners && (
              <p className="notice">
                No active, unsuspended owner is available. Review the member
                accounts before arranging club access changes.
              </p>
            )}
            <dl className="admin-account-stats">
              {[
                ["Members", data.counts.members],
                ["Live requests", data.counts.active_jobs],
                ["Upcoming bookings", data.counts.upcoming_bookings],
                ["Open booking cases", data.counts.open_cases],
                ["Pending invitations", data.counts.pending_invitations],
              ].map(([name, value]) => (
                <div key={name as string}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </header>
          <nav className="row wrap gap" aria-label="Club sections">
            {Object.entries(clubViews).map(([k, title]) => (
              <Link
                key={k}
                className={`button ${view === k ? "" : "secondary"}`}
                aria-current={view === k ? "page" : undefined}
                href={url({
                  view: k,
                  page: "1",
                  q: "",
                  state: "all",
                  role: "all",
                })}
                scroll={false}
              >
                {title}
              </Link>
            ))}
          </nav>
          <div className="row between wrap">
            <h3>{clubViews[view]}</h3>
            <p role="status">
              {data.total} matching {data.total === 1 ? "record" : "records"} ·
              Page {page} of {Math.max(1, Math.ceil(data.total / 25))}
            </p>
          </div>
          {(q || state !== "all" || role !== "all") && (
            <p className="muted">
              Filters:{" "}
              {[
                q && `“${q}”`,
                state !== "all" && label(state),
                role !== "all" && label(role),
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          )}
          {view === "invitations" && (
            <p>
              Club owners manage invitations from their Club & team workspace.
              Expired invitations are shown separately from pending invitations.
            </p>
          )}
          {!data.items.length && (
            <div className="panel padded">
              <p>No {clubViews[view].toLowerCase()} match this view.</p>
              {(q || state !== "all" || role !== "all") && (
                <Link
                  href={url({ q: "", state: "all", role: "all", page: "1" })}
                  className="text-link"
                  scroll={false}
                >
                  Clear filters
                </Link>
              )}
            </div>
          )}
          <div className="club-record-list">
            {data.items.map((x: any) => (
              <article className="panel padded" key={x.id}>
                {view === "members" ? (
                  <>
                    <div className="row between wrap">
                      <h4>{account(x.id, x.full_name)}</h4>
                      <span className="badge">{x.role}</span>
                    </div>
                    <p>{x.email}</p>
                    <p>
                      {x.available
                        ? "Account available"
                        : `Account unavailable · ${label(x.account_state)} · ${label(x.verification_status)}`}
                      {x.is_practitioner ? " · Practitioner account" : ""}
                    </p>
                  </>
                ) : view === "jobs" ? (
                  <>
                    <div className="row between wrap">
                      <h4>{x.title}</h4>
                      <span className="badge">
                        {x.removed_at ? "Removed" : label(x.status)}
                      </span>
                    </div>
                    <p>
                      {x.sport} · {x.county} · {label(x.cover_type)}
                    </p>
                    <p>
                      {x.cover_type === "fixture"
                        ? "Fixture"
                        : "Applications close"}
                      :{" "}
                      {when(
                        x.cover_type === "fixture"
                          ? x.starts_at
                          : x.application_deadline,
                      )}{" "}
                      · Ireland time
                    </p>
                    <p>
                      Owner: {account(x.owner_id, x.owner_name)} · Payer:{" "}
                      {account(x.payer_id, x.payer_name)}
                    </p>
                    <p>
                      {x.cover_type === "fixture"
                        ? `${x.quotes} ${x.quotes === 1 ? "quote" : "quotes"}`
                        : `${x.applicants} ${x.applicants === 1 ? "applicant" : "applicants"}`}
                    </p>
                    <Link
                      className="button secondary small-button"
                      href={`/jobs/${x.id}`}
                    >
                      Review request
                    </Link>
                  </>
                ) : view === "bookings" ? (
                  <>
                    <div className="row between wrap">
                      <h4>{x.title}</h4>
                      <span className="badge">{label(x.status)}</span>
                    </div>
                    <p>
                      {when(x.starts_at)}–{when(x.ends_at)}
                      {x.end_estimated && " (estimated end)"} · Ireland time
                    </p>
                    <p>
                      Practitioner:{" "}
                      {x.practitioner_name ||
                        "Identity available after payment"}
                    </p>
                    <p>Payer: {account(x.payer_id, x.payer_name)}</p>
                    <p>
                      Payment: {label(x.payment_status)} · Payout:{" "}
                      {label(x.payout_status)}
                    </p>
                    <p>
                      Practitioner fee {x.currency} {(x.fee / 100).toFixed(2)} ·
                      Platform fee {x.currency}{" "}
                      {(x.platform_fee / 100).toFixed(2)}
                    </p>
                    {x.open_cases > 0 && (
                      <p className="notice">
                        {x.open_cases} open support{" "}
                        {x.open_cases === 1 ? "case" : "cases"}
                      </p>
                    )}
                    <Link
                      className="button secondary small-button"
                      href={`/bookings/${x.id}`}
                    >
                      Review booking
                    </Link>
                  </>
                ) : (
                  <>
                    <div className="row between wrap">
                      <h4>{x.invitee_email}</h4>
                      <span className="badge">{label(x.status)}</span>
                    </div>
                    <p>
                      Invited as {x.role} · Invited by{" "}
                      {x.invited_by || "Former member"}
                    </p>
                    <p>Expires {when(x.expires_at)} · Ireland time</p>
                    {x.responded_at && (
                      <p>Responded {when(x.responded_at)} · Ireland time</p>
                    )}
                  </>
                )}
              </article>
            ))}
          </div>
          <nav className="row wrap gap" aria-label="Club record pages">
            <button
              type="button"
              className="button secondary"
              disabled={page === 1}
              onClick={() =>
                router.push(url({ page: String(page - 1) }), { scroll: false })
              }
            >
              Previous records
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={page * 25 >= data.total}
              onClick={() =>
                router.push(url({ page: String(page + 1) }), { scroll: false })
              }
            >
              Next records
            </button>
          </nav>
        </>
      )}
    </section>
  );
}
