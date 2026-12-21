"use client";
import { AdminBulkUsers, type SelectedAccount } from "./admin-bulk-users";
import { AdminFilterContent } from "./admin-shell";
import { useEffect, useState } from "react";
import Link from "next/link";
import { StaffAccess } from "./staff-access";
import { AdminAccountSummary } from "./admin-account-summary";
import { AdminAccountHistory } from "./admin-account-history";
import { useSearchParams } from "next/navigation";

type Props = {
  view: string;
  directoryKind?: string;
  api: (path: string, method?: string, body?: any) => Promise<any>;
  notify: (message: string) => void;
  onChange: () => Promise<void>;
};
const label = (s: string) => s.replaceAll("_", " ");
const money = (n: string | number) =>
  new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" }).format(
    Number(n) / 100,
  );
const date = (s: string) =>
  new Intl.DateTimeFormat("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(s));

export function AdminManagement({
  view,
  directoryKind,
  api,
  notify,
  onChange,
}: Props) {
  const search = useSearchParams();
  const account = view === "directory" ? search.get("account") : null;
  const [query, setQuery] = useState(""),
    [page, setPage] = useState(1),
    [revision, setRevision] = useState(0);
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [staffAccount, setStaffAccount] = useState<string | null>(null);
  const [historyAccount, setHistoryAccount] = useState<string | null>(null);
  const [expandedAccounts, setExpandedAccounts] = useState<
    Record<string, boolean>
  >({});
  const [selected, setSelected] = useState<Record<string, SelectedAccount>>({});
  const selectedAccounts = Object.values(selected);
  const directoryParams = new URLSearchParams(query);
  if (
    directoryKind &&
    (directoryKind !== "user" || !directoryParams.get("kind"))
  )
    directoryParams.set("kind", directoryKind);
  if (account) directoryParams.set("account", account);
  const directoryFilters = directoryParams.toString();
  useEffect(() => setSelected({}), [view, directoryFilters]);
  const visibleAccounts = (data?.items ?? []).filter(
    (p: any) => p.kind !== "organisation",
  );
  const allVisibleSelected =
    visibleAccounts.length > 0 &&
    visibleAccounts.every((p: any) => selected[p.id]);
  const extraVisible = visibleAccounts.filter(
    (p: any) => !selected[p.id],
  ).length;
  const summary = view === "overview" || view === "finance";
  useEffect(() => {
    let active = true;
    setData(null);
    setError("");
    api(
      summary
        ? view === "finance"
          ? "/v1/admin/finance/summary"
          : "/v1/admin/overview"
        : `/v1/admin/${view}?${view === "directory" ? directoryFilters : query}&page=${account ? 1 : page}`,
    )
      .then((result) => {
        if (active) setData(result);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [view, summary, query, page, revision, api, account, directoryFilters]);
  async function accountAction(id: string, suspended: boolean) {
    if (busy) return;
    setBusy(id);
    try {
      await api(`/v1/admin/users/${id}/status`, "POST", {
        suspended,
        reason: notes[id],
      });
      setRevision((r) => r + 1);
      await onChange();
      notify("Account access updated and audited.");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }
  async function remove(id: string) {
    if (busy) return;
    setBusy(id);
    try {
      await api(`/v1/admin/jobs/${id}/remove`, "POST", { reason: notes[id] });
      setRevision((r) => r + 1);
      await onChange();
      notify(
        "Advertisement removed. The decision is recorded and affected users will be notified.",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }
  async function exportDirectory() {
    if (busy) return;
    setBusy("directory-export");
    setError("");
    try {
      const response = await fetch(
        `/api/v1/admin/directory/export?${directoryFilters}`,
        { cache: "no-store" },
      );
      if (!response.ok) {
        const failure = await response.json();
        throw new Error(failure.error || "Account export failed.");
      }
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = "pitchside-accounts.csv";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify(
        "Matching accounts exported. This download is recorded in the audit log.",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }
  async function exportLedger(form: HTMLFormElement) {
    if (busy) return;
    setBusy("export");
    setError("");
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form))
      if (String(value)) params.set(key, String(value));
    try {
      const response = await fetch(`/api/v1/admin/finance/export?${params}`);
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || "The export could not be downloaded.");
      }
      const url = URL.createObjectURL(await response.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = "pitchside-financial-ledger.csv";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      await onChange();
      notify(
        "Financial ledger exported. The export is recorded in the audit log.",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  }
  return (
    <section aria-label={`${label(view)} management`} className="stack">
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      {account && (
        <div className="notice stack">
          <p>Account workspace.</p>
          <Link href="/admin?tab=directory" className="text-link">
            Browse all users
          </Link>
        </div>
      )}
      {view === "directory" && (
        <div>
          <Link className="button secondary" href="/admin?tab=bulk_history">
            Bulk action history
          </Link>
        </div>
      )}
      {view === "directory" && selectedAccounts.length > 0 && (
        <AdminBulkUsers
          selected={selectedAccounts}
          api={api}
          busy={busy !== null}
          setBusy={(value) => setBusy(value ? "bulk" : null)}
          clear={() => setSelected({})}
          onComplete={() => setRevision((r) => r + 1)}
        />
      )}
      {!summary && !account && (
        <AdminFilterContent
          onClear={() => {
            setQuery("");
            setPage(1);
            setRevision((r) => r + 1);
          }}
        >
          <form
            className="panel padded stack"
            onSubmit={(e) => {
              e.preventDefault();
              const params = new URLSearchParams();
              for (const [key, value] of new FormData(e.currentTarget))
                if (String(value).trim()) params.set(key, String(value).trim());
              setQuery(params.toString());
              setPage(1);
              setRevision((r) => r + 1);
            }}
          >
            <div className="form-grid">
              <label>
                Search {view}
                <input
                  name="q"
                  maxLength={160}
                  placeholder={
                    view === "directory"
                      ? "Name, email or club"
                      : view === "jobs"
                        ? "Title, organiser or club"
                        : "Title, organiser or confirmed practitioner"
                  }
                />
              </label>
              {view !== "directory" && (
                <label>
                  Status
                  <select name="status" aria-label="Status">
                    <option value="">All statuses</option>
                    {(view === "jobs"
                      ? [
                          "draft",
                          "awaiting_payment",
                          "open",
                          "reserved",
                          "filled",
                          "closed",
                          "expired",
                        ]
                      : [
                          "awaiting_payment",
                          "confirmed",
                          "awaiting_completion",
                          "completed",
                          "cancelled",
                          "disputed",
                        ]
                    ).map((s) => (
                      <option key={s} value={s}>
                        {label(s)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {view === "jobs" && (
                <>
                  <label>
                    Sport
                    <select name="sport" aria-label="Sport">
                      <option value="">All sports</option>
                      {[
                        "Gaelic football",
                        "Hurling",
                        "Camogie",
                        "Soccer",
                        "Rugby",
                        "Athletics",
                        "Other",
                      ].map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    County
                    <input
                      name="county"
                      maxLength={60}
                      placeholder="All counties"
                    />
                  </label>
                  <label>
                    Cover type
                    <select name="type" aria-label="Cover type">
                      <option value="">All cover types</option>
                      {["fixture", "seasonal", "yearly"].map((s) => (
                        <option key={s} value={s}>
                          {label(s)}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              {view === "directory" && (
                <>
                  <label>
                    County
                    <input
                      name="county"
                      maxLength={60}
                      placeholder="All counties"
                    />
                  </label>
                  {directoryKind !== "organisation" && (
                    <>
                      <label>
                        Verification status
                        <select name="status" aria-label="Verification status">
                          <option value="">All verification statuses</option>
                          {[
                            "pending",
                            "needs_information",
                            "verified",
                            "restricted",
                            "suspended",
                          ].map((s) => (
                            <option key={s} value={s}>
                              {label(s)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Account state
                        <select name="state" aria-label="Account state">
                          <option value="">All account states</option>
                          {["active", "closing", "closed"].map((s) => (
                            <option key={s} value={s}>
                              {label(s)}
                            </option>
                          ))}
                        </select>
                      </label>
                    </>
                  )}
                  <label>
                    Joined from
                    <input name="from" type="date" />
                  </label>
                  <label>
                    Joined to
                    <input name="to" type="date" />
                  </label>
                </>
              )}
              {view === "directory" ? (
                directoryKind && directoryKind !== "user" ? null : (
                  <label>
                    Account type
                    <select name="kind" aria-label="Account type">
                      <option value="">
                        {directoryKind === "user"
                          ? "All users"
                          : "All accounts & clubs"}
                      </option>
                      {[
                        "practitioner",
                        "organiser",
                        "organisation",
                        "administrator",
                      ]
                        .filter(
                          (k) =>
                            directoryKind !== "user" || k !== "organisation",
                        )
                        .map((k) => (
                          <option key={k} value={k}>
                            {label(k)}
                          </option>
                        ))}
                    </select>
                  </label>
                )
              ) : (
                <>
                  <label>
                    Fixture date from
                    <input name="from" type="date" />
                  </label>
                  <label>
                    Fixture date to
                    <input name="to" type="date" />
                  </label>
                </>
              )}
            </div>
            <button className="button" type="submit">
              Apply filters
            </button>
          </form>
        </AdminFilterContent>
      )}
      {!data ? (
        !error && <p role="status">Loading {label(view)}…</p>
      ) : summary ? (
        <>
          {view === "overview" && (
            <>
              <Link className="button secondary" href="/admin?tab=analytics">
                View activity trends & conversion
              </Link>
              <div className="stats-grid">
                {Object.entries(data.counts).map(([key, value]) => (
                  <div className="stat-card" key={key}>
                    <strong>{String(value)}</strong>
                    <span>{label(key)}</span>
                  </div>
                ))}
              </div>
            </>
          )}
          <div className="panel padded stack">
            <h2>Payments & revenue</h2>
            <p>
              Gross recorded amounts in EUR. Refunds are shown separately.
              Processing charges and net revenue are unavailable until provider
              reconciliation.
            </p>
            {data.finance.length === 0 ? (
              <p>No financial entries recorded.</p>
            ) : (
              data.finance.map((p: any) => (
                <article className="admin-item" key={p.provider}>
                  <h3>
                    {p.provider === "local_simulator"
                      ? "Local simulation — no money transferred"
                      : "Stripe test ledger — sandbox amounts"}
                  </h3>
                  <dl className="admin-finance-grid">
                    {[
                      ["Gross booking payments", p.booking_gross_minor],
                      [
                        "Gross platform booking fees",
                        p.platform_fees_gross_minor,
                      ],
                      ["Gross advertisement payments", p.advert_gross_minor],
                      ["Recorded refunds", p.refunds_minor],
                      ["Recorded payouts", p.payouts_minor],
                    ].map(([name, value]) => (
                      <div key={name}>
                        <dt>{name}</dt>
                        <dd>{money(value)}</dd>
                      </div>
                    ))}
                  </dl>
                </article>
              ))
            )}
          </div>
          {view === "finance" && (
            <form
              className="panel padded stack"
              onSubmit={(e) => {
                e.preventDefault();
                void exportLedger(e.currentTarget);
              }}
            >
              <h2>Export financial ledger</h2>
              <p>
                CSV includes provider, transaction type, status and amounts in
                cents. Dates filter transaction time in Europe/Dublin. Exports
                include at most 10,000 entries.
              </p>
              <div className="form-grid">
                <label>
                  Transaction date from
                  <input type="date" name="from" />
                </label>
                <label>
                  Transaction date to
                  <input type="date" name="to" />
                </label>
              </div>
              <button className="button" type="submit" disabled={busy !== null}>
                {busy === "export" ? "Preparing export…" : "Download CSV"}
              </button>
            </form>
          )}
        </>
      ) : (
        <div className="panel padded stack">
          <p role="status">
            {data.total}{" "}
            {view === "directory"
              ? directoryKind === "organisation"
                ? "clubs"
                : directoryKind === "practitioner"
                  ? "practitioners"
                  : "users"
              : view}{" "}
            · Page {data.page} of{" "}
            {Math.max(1, Math.ceil(data.total / data.page_size))}
          </p>
          {view === "directory" && (
            <div className="row between wrap gap admin-directory-export">
              <p className="small muted">
                Export all matching records across pages, up to 5,000.
              </p>
              <button
                className="button secondary"
                disabled={busy !== null || !data.total}
                onClick={() => void exportDirectory()}
              >
                {busy === "directory-export"
                  ? "Preparing CSV…"
                  : directoryKind === "organisation"
                    ? "Export matching clubs"
                    : "Export matching accounts"}
              </button>
            </div>
          )}
          {view === "directory" &&
            directoryKind !== "organisation" &&
            !account && (
              <div className="row between wrap gap admin-selection-toolbar">
                <label className="check-label">
                  <input
                    type="checkbox"
                    checked={allVisibleSelected}
                    disabled={
                      busy !== null ||
                      !visibleAccounts.length ||
                      (!allVisibleSelected &&
                        selectedAccounts.length + extraVisible > 50)
                    }
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSelected((old) => {
                        const next = { ...old };
                        for (const person of visibleAccounts) {
                          if (checked)
                            next[person.id] = {
                              id: person.id,
                              name: person.name,
                            };
                          else delete next[person.id];
                        }
                        return next;
                      });
                    }}
                  />{" "}
                  Select this page
                </label>
                <span className="small muted">
                  {selectedAccounts.length}/50 selected · Kept across pages;
                  cleared when filters change.
                </span>
              </div>
            )}
          {data.items.length === 0 && <p>No {view} match these filters.</p>}
          {data.items.map((x: any) =>
            view === "directory" ? (
              <div
                key={`${x.kind}:${x.id}`}
                className={
                  !account && x.kind !== "organisation"
                    ? "admin-selectable-account"
                    : ""
                }
              >
                {!account && x.kind !== "organisation" && (
                  <input
                    className="admin-account-checkbox"
                    type="checkbox"
                    aria-label={`Select ${x.name}`}
                    checked={Boolean(selected[x.id])}
                    disabled={
                      busy !== null ||
                      (!selected[x.id] && selectedAccounts.length >= 50)
                    }
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSelected((old) => {
                        const next = { ...old };
                        if (checked) next[x.id] = { id: x.id, name: x.name };
                        else delete next[x.id];
                        return next;
                      });
                    }}
                  />
                )}
                <details
                  className="admin-item admin-account-row"
                  open={Boolean(account) || Boolean(expandedAccounts[x.id])}
                  onToggle={(e) => {
                    const open = e.currentTarget.open;
                    setExpandedAccounts((old) =>
                      old[x.id] === open ? old : { ...old, [x.id]: open },
                    );
                  }}
                >
                  <summary className="row between wrap">
                    <h3>{x.name}</h3>
                    <span className="badge">{label(x.kind)}</span>
                    <span className="muted">{x.email || x.county}</span>
                    <span className="small">
                      {account || expandedAccounts[x.id]
                        ? x.kind === "organisation"
                          ? "Club details"
                          : "Account details"
                        : x.kind === "organisation"
                          ? "View club"
                          : "View account"}
                    </span>
                  </summary>
                  <p className="small muted">
                    ID: <code>{x.id}</code>
                  </p>
                  <p>
                    {x.email || x.county}
                    {x.email && x.profession ? ` · ${x.profession}` : ""}
                  </p>
                  {x.kind === "organisation" ? (
                    <Link
                      className="button secondary small-button"
                      href={`/admin?tab=clubs&club=${x.id}`}
                    >
                      Open club workspace
                    </Link>
                  ) : (
                    <>
                      {(account || expandedAccounts[x.id]) && (
                        <AdminAccountSummary
                          key={`summary:${x.id}:${revision}`}
                          id={x.id}
                          api={api}
                        />
                      )}
                      {!account && (
                        <Link
                          className="button secondary small-button"
                          href={`/admin?tab=directory&account=${x.id}`}
                        >
                          Open account workspace
                        </Link>
                      )}
                      <Link
                        className="text-link"
                        href={`/admin?tab=flags&target=${x.id}`}
                      >
                        Flag this account
                      </Link>
                      <p>
                        Account status:{" "}
                        {label(
                          x.account_state === "active"
                            ? x.status
                            : x.account_state,
                        )}
                      </p>
                      <button
                        className="button secondary small-button"
                        disabled={busy !== null}
                        aria-expanded={historyAccount === x.id}
                        aria-controls={`account-history-${x.id}`}
                        onClick={() =>
                          setHistoryAccount((id) => (id === x.id ? null : x.id))
                        }
                      >
                        {historyAccount === x.id
                          ? "Close account history"
                          : "View account history"}
                      </button>
                      {historyAccount === x.id && (
                        <AdminAccountHistory
                          key={`${x.id}:${revision}`}
                          accountId={x.id}
                          api={api}
                        />
                      )}
                      {!x.is_admin && x.account_state === "active" && (
                        <>
                          <button
                            className="button secondary small-button"
                            aria-expanded={staffAccount === x.id}
                            onClick={() =>
                              setStaffAccount(
                                staffAccount === x.id ? null : x.id,
                              )
                            }
                          >
                            {staffAccount === x.id
                              ? "Close staff access"
                              : "Manage staff access"}
                          </button>
                          {staffAccount === x.id && (
                            <StaffAccess key={x.id} request={api} id={x.id} />
                          )}
                        </>
                      )}
                      {x.account_state !== "active" ? (
                        <p>
                          Account {label(x.account_state)}. Access cannot be
                          restored. Review cleanup in Admin → Privacy.
                        </p>
                      ) : x.is_admin ? (
                        <p className="small muted">
                          Administrator access requires a separate access
                          review.
                        </p>
                      ) : (
                        <>
                          <label>
                            Reason for access change
                            <textarea
                              minLength={10}
                              maxLength={2000}
                              value={notes[x.id] || ""}
                              onChange={(e) =>
                                setNotes((n) => ({
                                  ...n,
                                  [x.id]: e.target.value,
                                }))
                              }
                            />
                          </label>
                          <button
                            className="button secondary"
                            disabled={
                              busy !== null ||
                              (notes[x.id] || "").trim().length < 10
                            }
                            onClick={() =>
                              void accountAction(x.id, x.status !== "suspended")
                            }
                          >
                            {x.status === "suspended"
                              ? "Restore access for review"
                              : "Suspend account"}
                          </button>
                          {x.status === "suspended" && (
                            <p className="small muted">
                              Restoration returns the account to pending
                              verification.
                            </p>
                          )}
                        </>
                      )}
                    </>
                  )}
                </details>
              </div>
            ) : (
              <article className="admin-item" key={x.id}>
                <div className="row between wrap">
                  <h3>{x.title}</h3>
                  <span className="badge">
                    {x.removed_at ? "Removed by admin" : label(x.status)}
                  </span>
                </div>
                <p>{date(x.starts_at)} · Europe/Dublin</p>
                <p>
                  Organiser: {x.organiser}
                  {x.organisation_name ? ` · ${x.organisation_name}` : ""}
                </p>
                {view === "jobs" ? (
                  <>
                    <p>
                      {x.sport} · {x.county} · {label(x.cover_type)} ·{" "}
                      {x.quote_count} active quotes · {x.application_count}{" "}
                      applications
                    </p>
                    <Link className="text-link" href={`/jobs/${x.id}`}>
                      Review opportunity
                    </Link>
                    {x.removed_at ? (
                      <p>
                        Removed {date(x.removed_at)}. The history is retained
                        for review.
                      </p>
                    ) : ["reserved", "filled"].includes(x.status) ? (
                      <p className="notice">
                        This job has a booking. Review the booking and use a
                        case to investigate changes.
                      </p>
                    ) : (
                      <>
                        <label>
                          Reason for removing this advertisement
                          <textarea
                            minLength={10}
                            maxLength={2000}
                            value={notes[x.id] || ""}
                            onChange={(e) =>
                              setNotes((n) => ({
                                ...n,
                                [x.id]: e.target.value,
                              }))
                            }
                          />
                        </label>
                        <p className="small muted">
                          Removal hides the advertisement and stops new
                          applications. It does not issue a refund.
                        </p>
                        <button
                          className="button secondary"
                          disabled={
                            busy !== null ||
                            (notes[x.id] || "").trim().length < 10
                          }
                          onClick={() => void remove(x.id)}
                        >
                          Remove advertisement
                        </button>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <p>
                      Practitioner: {x.practitioner} · Payer: {x.payer}
                    </p>
                    <p>
                      Practitioner fee {money(x.fee)} · Platform fee{" "}
                      {money(x.platform_fee)}
                    </p>
                    <p>
                      Payment: {label(x.payment_status)} · Payout:{" "}
                      {label(x.payout_status)} · {label(x.payment_provider)}
                    </p>
                    <Link
                      className="button secondary small-button"
                      href={`/bookings/${x.id}`}
                    >
                      Review booking
                    </Link>
                  </>
                )}
              </article>
            ),
          )}
          <nav className="row gap wrap" aria-label={`${view} pages`}>
            <button
              className="button secondary"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              Previous page
            </button>
            <button
              className="button secondary"
              disabled={page * data.page_size >= data.total}
              onClick={() => setPage((p) => p + 1)}
            >
              Next page
            </button>
          </nav>
        </div>
      )}
    </section>
  );
}
