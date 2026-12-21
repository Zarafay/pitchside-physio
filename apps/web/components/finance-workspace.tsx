"use client";
import { AdvertPayments } from "./advert-payments";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  useFinanceAccess,
  financeTabs,
} from "@pitchside/contracts/use-finance-access";
import { AdminManagement } from "./admin-management";
import { useAdminQueue, AdminQueueControls } from "./admin-queue";
import { RefundRequests } from "./refund-requests";
import { PaymentCancellation } from "./payment-cancellation";
import { ProviderRecovery } from "./provider-recovery";
import { ProviderBalances } from "./provider-balances";
import { Transfers } from "./transfers";
import { ConnectOperations } from "./connect-operations";
import { BankPayouts } from "./bank-payouts";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
const label = (value: string) => (value || "").replaceAll("_", " ");
const money = (value: string | number) =>
  new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" }).format(
    Number(value) / 100,
  );

export function FinanceWorkspace({
  request,
  notify,
}: {
  request: Request;
  notify: (value: string) => void;
}) {
  const access = useFinanceAccess(request);
  return (
    <section className="stack" aria-label="Finance workspace">
      <div className="row between wrap gap">
        <div>
          <h1>Finance workspace</h1>
          <p>
            Review payments, resolve refunds and track practitioner settlement.
          </p>
        </div>
        <button
          className="button secondary"
          onClick={() => void access.refresh()}
        >
          Refresh access
        </button>
      </div>
      {access.error && (
        <p className="error-box" role="alert">
          {access.error}
        </p>
      )}
      {!access.ready ? (
        !access.error && <p role="status">Checking finance access…</p>
      ) : (
        <FinanceContent request={access.request} notify={notify} />
      )}
    </section>
  );
}
function FinanceContent({
  request,
  notify,
}: {
  request: Request;
  notify: (value: string) => void;
}) {
  const params = useSearchParams(),
    router = useRouter();
  const tab = financeTabs.some(([key]) => key === params.get("tab"))
    ? params.get("tab")!
    : "summary";
  const queue = useAdminQueue(
    ["payments", "provider_events"].includes(tab) ? tab : "",
    request,
    true,
    "/finance",
  );
  return (
    <>
      <nav className="tab-bar admin-queue-tabs" aria-label="Finance sections">
        {financeTabs.map(([key, title]) => (
          <button
            key={key}
            aria-current={key === tab ? "page" : undefined}
            className={key === tab ? "active" : ""}
            onClick={() => router.replace(`/finance?tab=${key}`)}
          >
            {title}
          </button>
        ))}
      </nav>
      {tab === "summary" ? (
        <AdminManagement
          view="finance"
          api={request}
          notify={notify}
          onChange={async () => {}}
        />
      ) : tab === "bookings" || tab === "disputes" ? (
        <FinanceRecords key={tab} tab={tab} request={request} />
      ) : ["advert_payments", "advert_events"].includes(tab) ? (
        <AdvertPayments
          key={tab + (params.get("q") || "")}
          request={request}
          finance
          events={tab === "advert_events"}
          initialQuery={params.get("q") || ""}
        />
      ) : ["advert_recovery", "advert_refund_recovery"].includes(tab) ? (
        <ProviderRecovery
          key={tab}
          refund={tab === "advert_refund_recovery"}
          request={request}
          advert
          initialQuery={params.get("q") || ""}
        />
      ) : tab === "transfers" ? (
        <Transfers
          key={params.get("q") || ""}
          request={request}
          initialQuery={params.get("q") || ""}
        />
      ) : tab === "connect_accounts" ? (
        <ConnectOperations request={request} />
      ) : tab === "bank_payouts" ? (
        <BankPayouts request={request} administrator />
      ) : (
        <>
          {tab === "provider_events" && <ProviderRecovery request={request} />}
          <AdminQueueControls queue={queue} />
          {queue.error && <p role="alert">{queue.error}</p>}
          {queue.data?.items.length === 0 && (
            <p className="notice">No matching records.</p>
          )}
          {queue.data?.items.map((row: any) => (
            <article className="panel padded stack" key={row.id}>
              <div className="row between wrap">
                <h2>{row.title || label(row.event_type)}</h2>
                <span className="badge">{label(row.status)}</span>
              </div>
              {row.amount != null && (
                <p>
                  {money(row.amount)} · {row.currency?.toUpperCase()}
                </p>
              )}
              <p className="small muted" style={{ overflowWrap: "anywhere" }}>
                {row.provider_object_id || row.object_id || row.id}
              </p>
              {(row.review_reason || row.error) && (
                <p className="notice">
                  {label(row.review_reason || row.error)}
                </p>
              )}
              {tab === "payments" ? (
                <>
                  <RefundRequests
                    bookingId={row.booking_id}
                    request={request}
                  />
                  <PaymentCancellation
                    bookingId={row.booking_id}
                    request={request}
                  />
                </>
              ) : (
                <p>
                  {row.attempts} processing attempt(s). Review provider evidence
                  before changing settlement.
                </p>
              )}
            </article>
          ))}
        </>
      )}
    </>
  );
}
function FinanceRecords({
  tab,
  request,
}: {
  tab: "bookings" | "disputes";
  request: Request;
}) {
  const params = useSearchParams(),
    router = useRouter(),
    q = params.get("q") || "";
  const [page, setPage] = useState(1),
    [cursor, setCursor] = useState<Record<string, string>>({}),
    [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null);
  const path =
    tab === "bookings"
      ? `/v1/admin/bookings?${new URLSearchParams({ q, page: String(page) })}`
      : `/v1/admin/finance/disputes?${new URLSearchParams({ q, ...cursor })}`;
  const key = `${path}:${revision}`;
  useEffect(() => {
    let active = true;
    request(path)
      .then((data) => {
        if (active) {
          if (data.reset_required) setCursor({});
          else setResult({ key, data });
        }
      })
      .catch((e) => {
        if (active) setResult({ key, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [request, path, key]);
  const current = result?.key === key ? result : null,
    data = current?.data;
  return (
    <>
      <form
        className="panel padded stack"
        key={q}
        onSubmit={(e) => {
          e.preventDefault();
          const query = String(
            new FormData(e.currentTarget).get("q") || "",
          ).trim();
          setPage(1);
          setCursor({});
          setRevision((n) => n + 1);
          router.replace(`/finance?${new URLSearchParams({ tab, q: query })}`);
        }}
      >
        <label className="field">
          Search {tab}
          <input
            name="q"
            defaultValue={q}
            maxLength={160}
            placeholder="Booking ID or fixture title"
          />
        </label>
        <div className="row gap">
          <button className="button">Search</button>
          <button
            type="button"
            className="button secondary"
            onClick={() => setRevision((n) => n + 1)}
          >
            Refresh records
          </button>
        </div>
      </form>
      {current?.error && <p role="alert">{current.error}</p>}
      {!current && <p role="status">Loading {tab}…</p>}
      {data && (
        <>
          <p role="status">
            {data.total} matching records · {data.items.length} shown
          </p>
          {!data.items.length && <p className="notice">No matching {tab}.</p>}
          {data.items.map((row: any) => (
            <article className="panel padded stack" key={row.id}>
              <div className="row between wrap gap">
                <h2>{row.title}</h2>
                <span className="badge">{label(row.status)}</span>
              </div>
              <p className="small muted" style={{ overflowWrap: "anywhere" }}>
                Booking {tab === "bookings" ? row.id : row.booking_id}
              </p>
              {tab === "bookings" ? (
                <>
                  <p>
                    {row.organiser} · {row.practitioner}
                  </p>
                  <p>
                    Booking total{" "}
                    {money(Number(row.fee) + Number(row.platform_fee))} ·{" "}
                    {label(row.payment_status)} · {label(row.payment_provider)}
                  </p>
                  {row.payment_provider === "stripe_test" ? (
                    <>
                      <RefundRequests bookingId={row.id} request={request} />
                      <PaymentCancellation
                        bookingId={row.id}
                        request={request}
                      />
                    </>
                  ) : (
                    <p className="notice">
                      Local simulated booking. No provider refund instruction is
                      available.
                    </p>
                  )}
                </>
              ) : (
                <>
                  <p>
                    {money(row.amount)} · {row.currency?.toUpperCase()} ·{" "}
                    {label(row.evidence_deadline_state)}
                  </p>
                  {row.evidence_due_at && (
                    <p>
                      Evidence due{" "}
                      {new Date(
                        Number(row.evidence_due_at) * 1000,
                      ).toLocaleString("en-IE", {
                        timeZone: "Europe/Dublin",
                      })}{" "}
                      (Ireland time)
                    </p>
                  )}
                  {row.balance_review_reason && (
                    <p className="notice">{label(row.balance_review_reason)}</p>
                  )}
                  <ProviderBalances caseId={row.id} request={request} />
                  <Link
                    className="text-link"
                    href={`/finance?tab=bookings&q=${encodeURIComponent(row.booking_id)}`}
                  >
                    Review booking payments
                  </Link>
                </>
              )}
            </article>
          ))}
          <div className="row gap wrap" aria-label="Finance pagination">
            <button
              className="button secondary"
              disabled={tab === "bookings" ? page === 1 : !data.previous_cursor}
              onClick={() =>
                tab === "bookings"
                  ? setPage((n) => n - 1)
                  : setCursor({ before: data.previous_cursor })
              }
            >
              Previous page
            </button>
            <button
              className="button secondary"
              disabled={
                tab === "bookings"
                  ? page * data.page_size >= data.total
                  : !data.next_cursor
              }
              onClick={() =>
                tab === "bookings"
                  ? setPage((n) => n + 1)
                  : setCursor({ after: data.next_cursor })
              }
            >
              Next page
            </button>
          </div>
        </>
      )}
    </>
  );
}
