"use client";
import { useState } from "react";
import { AdvertRefundActionForm } from "./advert-refund-action";
import Link from "next/link";
import {
  useAdvertResource,
  useAdvertReview,
  advertReviewCopy,
  advertRefundReviewCopy,
  type AdvertRequest,
} from "@pitchside/contracts/use-advert-payments";
import {
  advertRecoveryForms,
  advertOrderFilters,
  advertEventFilters,
  advertPaymentState,
  advertEventLabel,
  advertMoney,
  advertRefundLabel,
  advertWhen,
} from "@pitchside/contracts/advert-payments";

function Paging({
  data,
  move,
}: {
  data: any;
  move: (key: string, value: string) => void;
}) {
  return (
    <div className="row between wrap gap">
      <span className="small muted">
        {data.total} record{data.total === 1 ? "" : "s"}
      </span>
      <div className="row gap">
        <button
          className="button secondary"
          disabled={!data.previous_cursor}
          onClick={() => move("before", data.previous_cursor)}
        >
          Previous
        </button>
        <button
          className="button secondary"
          disabled={!data.next_cursor}
          onClick={() => move("after", data.next_cursor)}
        >
          Next
        </button>
      </div>
    </div>
  );
}
export function AdvertPayments({
  request,
  finance = false,
  events = false,
  initialQuery = "",
}: {
  request: AdvertRequest;
  finance?: boolean;
  events?: boolean;
  initialQuery?: string;
}) {
  const [q, setQ] = useState(initialQuery),
    [query, setQuery] = useState(initialQuery),
    [filter, setFilter] = useState(events ? "review" : "all"),
    [cursor, setCursor] = useState<Record<string, string>>({});
  const params = new URLSearchParams({ q: query, filter, ...cursor });
  const r = useAdvertResource(
    request,
    `/v1/${finance ? "admin/" : ""}${events ? "advert-events" : "advert-payments"}?${params}`,
  );
  return (
    <section
      className="stack"
      aria-label={events ? "Advert payment events" : "Advert payments"}
    >
      <div className="row between wrap gap">
        <div>
          <p className="eyebrow">
            {finance ? "FINANCE" : "YOUR PAYMENT HISTORY"}
          </p>
          <h1>{events ? "Advert payment events" : "Advert payments"}</h1>
          <p className="muted">
            {events
              ? "Review signed provider receipts and reconciliation issues."
              : finance
                ? "Review advert charges, publication and payment receipts."
                : "Your advert payments and publication receipts, all in one place."}
          </p>
        </div>
        <button className="button secondary" onClick={r.refresh}>
          Refresh
        </button>
      </div>
      <form
        className="row wrap gap"
        onSubmit={(e) => {
          e.preventDefault();
          setCursor({});
          setQuery(q);
        }}
      >
        <label className="advert-search">
          Search{" "}
          {events
            ? "event or payment reference"
            : "advert or payment reference"}
          <input
            value={q}
            maxLength={160}
            onChange={(e) => setQ(e.target.value)}
            placeholder={
              events ? "Reference or advert title" : "Advert title or reference"
            }
          />
        </label>
        <button className="button" type="submit">
          Search
        </button>
      </form>
      <div className="row wrap gap" aria-label="Payment filters">
        {(events ? advertEventFilters : advertOrderFilters).map(
          ([key, label]) => (
            <button
              key={key}
              className={"chip " + (filter === key ? "selected" : "")}
              aria-pressed={filter === key}
              onClick={() => {
                setFilter(key);
                setCursor({});
              }}
            >
              {label}
            </button>
          ),
        )}
      </div>
      {r.error ? (
        <div className="error-box" role="alert">
          {r.error}
        </div>
      ) : !r.data ? (
        <p role="status">Loading payments…</p>
      ) : (
        <>
          {!r.data.items.length && (
            <div className="panel padded">
              <h2>{query ? "No matching payments" : "No payments to show"}</h2>
              <p>
                Try another search or filter. Your records will appear here when
                an advert payment is started.
              </p>
            </div>
          )}
          {r.data.items.map((a: any) =>
            events ? (
              <article className="panel padded stack" key={a.id}>
                <div className="row between wrap">
                  <h2>{advertEventLabel(a.event_type)}</h2>
                  <span className="badge">{a.status}</span>
                </div>
                <p>{a.advert_title || "Unmatched payment"}</p>
                <p className="small muted">
                  {advertWhen(a.received_at)} · {a.attempts} processing
                  attempt(s)
                </p>
                {a.error && (
                  <p className="notice">{a.error.replaceAll("_", " ")}</p>
                )}
                {a.reclassified_at && (
                  <p className="notice">
                    Previously ignored; matched to this advert on{" "}
                    {advertWhen(a.reclassified_at)}. Original receipt retained.
                    This does not confirm a refund.
                  </p>
                )}
                <p className="advert-reference">
                  {a.provider_event_id}
                  <br />
                  {a.object_id}
                </p>
                {a.advert_order_id ? (
                  <Link
                    className="button secondary"
                    href={`/advert-payments/${a.advert_order_id}`}
                  >
                    View payment
                  </Link>
                ) : (
                  <p>
                    Order mapping needs reconciliation. No publication has been
                    inferred from this event.
                  </p>
                )}
              </article>
            ) : (
              <article className="panel padded advert-payment-row" key={a.id}>
                <div className="stack">
                  <span className={"badge " + advertPaymentState(a).tone}>
                    {advertPaymentState(a).label}
                  </span>
                  <h2>{a.advert_title}</h2>
                  <p className="muted">
                    Period {a.target_cycle} · {a.duration_days} days ·{" "}
                    {advertWhen(a.created_at)}
                  </p>
                  <small className="advert-reference">Reference {a.id}</small>
                </div>
                <div className="stack">
                  <strong className="advert-payment-amount">
                    {advertMoney(a.amount)}
                  </strong>
                  <Link
                    className="button secondary"
                    href={`/advert-payments/${a.id}`}
                  >
                    View payment
                  </Link>
                </div>
              </article>
            ),
          )}
          <Paging
            data={r.data}
            move={(key, value) => setCursor({ [key]: value })}
          />
        </>
      )}
    </section>
  );
}
export function AdvertPaymentDetail({
  request,
  id,
}: {
  request: AdvertRequest;
  id: string;
}) {
  const r = useAdvertResource(
    request,
    `/v1/advert-payments/${encodeURIComponent(id)}`,
  );
  return (
    <section
      className="stack advert-payment-detail"
      aria-label="Advert payment details"
    >
      <div className="row between wrap gap">
        <div>
          <p className="eyebrow">ADVERT PAYMENT</p>
          <div className="row gap">
            <Link
              className="advert-back"
              aria-label="Back to payments"
              href={
                r.data?.finance
                  ? "/finance?tab=advert_payments"
                  : "/advert-payments"
              }
            >
              ←
            </Link>
            <h1>Payment details</h1>
          </div>
        </div>
        <button className="button secondary" onClick={r.refresh}>
          Refresh status
        </button>
      </div>
      {r.error ? (
        <div className="error-box" role="alert">
          {r.error}
        </div>
      ) : !r.data ? (
        <p role="status">Loading payment…</p>
      ) : (
        <>
          <div className="advert-receipt-hero">
            <span className="badge">{advertPaymentState(r.data).label}</span>
            <p>Order total</p>
            <strong>{advertMoney(r.data.amount)}</strong>
            <h2>{r.data.advert_title}</h2>
            <p>{advertPaymentState(r.data).body}</p>
          </div>
          <div className="panel padded stack">
            <h2>Advert period</h2>
            <dl className="advert-facts">
              {[
                ["Period", String(r.data.target_cycle)],
                ["Purchased duration", `${r.data.duration_days} days`],
                ["Order created", advertWhen(r.data.created_at)],
                ["Payment received", advertWhen(r.data.captured_at)],
                ["Published", advertWhen(r.data.published_at)],
                [
                  "Application cutoff",
                  r.data.requested_application_deadline
                    ? advertWhen(r.data.requested_application_deadline)
                    : "Paid period end, capped by role end",
                ],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <p className="small muted">
              Dates are shown in Ireland time. Publication history does not mean
              the advert is still accepting applications.
            </p>
            <p className="advert-reference">
              Payment reference: {r.data.id}
              {r.data.receipt_id && (
                <>
                  <br />
                  Receipt: {r.data.receipt_id}
                </>
              )}
            </p>
            {r.data.finance && (
              <div className="notice">
                <strong>Finance review</strong>
                <p>
                  {r.data.refunds?.evidence_hold
                    ? "Refund evidence needs finance review. No further refund can be requested until it is reconciled."
                    : r.data.review_reason?.replaceAll("_", " ") ||
                      "No reconciliation issue recorded."}
                </p>
                {r.data.refunds?.evidence_hold && (
                  <Link href={`/finance?tab=advert_events&q=${id}`}>
                    Review refund evidence
                  </Link>
                )}
                <p className="advert-reference">
                  {r.data.provider_object_id || "No provider mapping"}
                  <br />
                  {r.data.platform_id}
                </p>
                {r.data.creation_reconciliation && (
                  <div className="stack small">
                    <strong>Original payment mapping recovered</strong>
                    <p>
                      {advertWhen(r.data.creation_reconciliation.created_at)} ·{" "}
                      {r.data.creation_reconciliation.reason}
                    </p>
                    <p className="advert-reference">
                      Creation event:{" "}
                      {r.data.creation_reconciliation.provider_event_id}
                      <br />
                      Provider request:{" "}
                      {r.data.creation_reconciliation.provider_request_id}
                      <br />
                      Recovery receipt: {r.data.creation_reconciliation.id}
                    </p>
                    <p>
                      Mapping recovery does not confirm payment or clear a
                      review hold.
                    </p>
                  </div>
                )}
                <AdvertRecoveryForm
                  key={`${id}:${r.data.provider_object_id || "unbound"}`}
                  request={request}
                  id={id}
                  available={
                    r.data.provider_object_id
                      ? r.data.recovery_available
                      : r.data.creation_recovery_available
                  }
                  mode={r.data.provider_object_id ? "event" : "creation"}
                  recovered={r.refresh}
                />
                {r.data.status === "review_required" && (
                  <AdvertReviewForm
                    key={`${id}:${r.data.review_version}`}
                    request={request}
                    id={id}
                    revision={r.data.review_version}
                    available={r.data.review_resolution_available}
                    resolved={r.refresh}
                  />
                )}
                {!!r.data.review_resolutions?.length && (
                  <div className="stack">
                    <h3>Recent review decisions</h3>
                    {r.data.review_resolutions.map((receipt: any) => (
                      <div className="advert-timeline-row" key={receipt.id}>
                        <div>
                          <strong>
                            {receipt.outcome.replaceAll("_", " ")}
                          </strong>
                          <p className="small muted">
                            {advertWhen(receipt.created_at)} · Previous hold:{" "}
                            {receipt.prior_reason.replaceAll("_", " ")}
                          </p>
                          <p>{receipt.reason}</p>
                          <p className="advert-reference">
                            {receipt.provider_event_id}
                            <br />
                            Review receipt: {receipt.id}
                          </p>
                        </div>
                      </div>
                    ))}
                    <p className="small muted">
                      Decisions record the outcome at that time. The status
                      above shows the current payment state.
                    </p>
                  </div>
                )}
              </div>
            )}
            <div className="row wrap gap">
              {r.data.advert_href && (
                <Link className="button" href={r.data.advert_href}>
                  View advert
                </Link>
              )}
              <Link className="button secondary" href="/support">
                Contact support
              </Link>
            </div>
          </div>
          {(r.data.finance || !!r.data.refunds?.instruction_count) && (
            <section
              className="panel padded stack"
              aria-label="Advert refund instructions"
            >
              <h2>Refund review</h2>
              <p>
                Reserved for review:{" "}
                <strong>{advertMoney(r.data.refunds.reserved_amount)}</strong> ·
                Provider confirmed:{" "}
                <strong>{advertMoney(r.data.refunds.refunded_amount)}</strong>
              </p>
              <p className="notice">
                {r.data.refunds.dispatch_unavailable_reason}
              </p>
              {r.data.finance && (
                <>
                  <p>
                    Available to refund:{" "}
                    <strong>
                      {advertMoney(r.data.refunds.refundable_amount)}
                    </strong>
                  </p>
                  {r.data.refunds.unavailable_reason && (
                    <p className="notice">
                      {r.data.refunds.unavailable_reason}
                    </p>
                  )}
                  <AdvertRefundActionForm
                    request={request}
                    id={id}
                    action="record"
                    remaining={r.data.refunds.refundable_amount}
                    available={!!r.data.refunds.can_request}
                    changed={r.refresh}
                  />
                </>
              )}
              <RefundHistory
                request={request}
                id={id}
                finance={r.data.finance}
                recoveryAvailable={r.data.refund_recovery_available}
                reviewAvailable={r.data.refund_review_available}
                changed={r.refresh}
              />
              <p className="small muted">
                Refund instructions do not change the advert’s publication
                status.
              </p>
            </section>
          )}
          <PaymentHistory
            key={`${id}:${r.data.review_version ?? r.data.status}`}
            request={request}
            id={id}
          />
        </>
      )}
      <Link
        href={
          r.data?.finance ? "/finance?tab=advert_payments" : "/advert-payments"
        }
      >
        {r.data?.finance
          ? "Back to finance payments"
          : "All your advert payments"}
      </Link>
    </section>
  );
}

function RefundHistory({
  request,
  id,
  finance,
  recoveryAvailable,
  reviewAvailable,
  changed,
}: {
  request: AdvertRequest;
  id: string;
  finance: boolean;
  recoveryAvailable: boolean;
  reviewAvailable: boolean;
  changed: () => void;
}) {
  const [cursor, setCursor] = useState<Record<string, string>>({});
  const r = useAdvertResource(
    request,
    `/v1/advert-payments/${id}/refund-history?${new URLSearchParams(cursor)}`,
  );
  return r.error ? (
    <p role="alert">{r.error}</p>
  ) : !r.data ? (
    <p role="status">Loading refund history…</p>
  ) : (
    <>
      {r.data.items.map((refund: any) => (
        <div className="advert-timeline-row" key={refund.id}>
          <div>
            <strong>
              {advertMoney(refund.amount)} · {advertRefundLabel(refund.status)}
            </strong>
            <p className="small muted">{advertWhen(refund.updated_at)}</p>
            {refund.reason && <p>{refund.reason}</p>}
            {refund.cancel_reason && (
              <p>Cancellation: {refund.cancel_reason}</p>
            )}
            <p className="advert-reference">Instruction: {refund.id}</p>
            {finance &&
              (["cancel", "dispatch", "refresh"] as const)
                .filter((action) => refund[`can_${action}`])
                .map((action) => (
                  <AdvertRefundActionForm
                    key={action}
                    request={request}
                    id={id}
                    action={action}
                    instruction={refund.id}
                    revision={refund.revision}
                    amount={refund.amount}
                    available={!!refund[`can_${action}`]}
                    changed={changed}
                  />
                ))}
            {finance && refund.last_review && (
              <p className="notice">
                Refund evidence reviewed on{" "}
                {advertWhen(refund.last_review.created_at)} ·{" "}
                {advertRefundLabel(refund.last_review.outcome)}.{" "}
                {refund.last_review.reason}
              </p>
            )}
            {finance && refund.review_needed && !!refund.execution_revision && (
              <AdvertReviewForm
                key={refund.id}
                request={request}
                id={id}
                instruction={refund.id}
                revision={refund.execution_revision}
                available={reviewAvailable}
                resolved={changed}
              />
            )}
            {finance && !!refund.execution_revision && (
              <AdvertRecoveryForm
                request={request}
                id={id}
                instruction={refund.id}
                available={recoveryAvailable}
                mode="refund"
                recovered={r.refresh}
              />
            )}
          </div>
        </div>
      ))}
      <Paging
        data={r.data}
        move={(key, value) => setCursor({ [key]: value })}
      />
    </>
  );
}
function AdvertReviewForm(props: {
  request: AdvertRequest;
  id: string;
  revision: number;
  instruction?: string;
  available: boolean;
  resolved: () => void;
}) {
  const r = useAdvertReview({ ...props, uuid: () => crypto.randomUUID() });
  const copy = props.instruction ? advertRefundReviewCopy : advertReviewCopy;
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void r.submit();
      }}
    >
      <h3>{copy.title}</h3>
      <p className="small">{copy.description}</p>
      {props.available ? (
        <>
          <label>
            Review event reference
            <input
              aria-label="Review event reference"
              value={r.event}
              onChange={(e) => r.setEvent(e.target.value)}
              maxLength={255}
              disabled={r.busy}
              placeholder="evt_…"
              required
            />
          </label>
          <label>
            Reason for review decision
            <textarea
              aria-label="Reason for review decision"
              value={r.reason}
              onChange={(e) => r.setReason(e.target.value)}
              minLength={10}
              maxLength={500}
              disabled={r.busy}
              required
            />
          </label>
          <button className="button secondary" disabled={r.disabled}>
            {r.busy
              ? "Verifying provider evidence…"
              : "Verify and process review"}
          </button>
        </>
      ) : (
        <p className="small muted">{copy.unavailable}</p>
      )}
      {r.result && (
        <p role={r.result.error ? "alert" : "status"}>{r.result.message}</p>
      )}
    </form>
  );
}

function AdvertRecoveryForm({
  request,
  id,
  instruction,
  available,
  mode,
  recovered,
}: {
  request: AdvertRequest;
  id: string;
  instruction?: string;
  available: boolean;
  mode: keyof typeof advertRecoveryForms;
  recovered: () => void;
}) {
  const copy = advertRecoveryForms[mode];
  const [event, setEvent] = useState(""),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [result, setResult] = useState<{
      request: AdvertRequest;
      message: string;
      error?: boolean;
    } | null>(null);
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !available || (mode === "refund" && !instruction)) return;
        setBusy(true);
        setResult(null);
        try {
          const r = await request(
            mode === "refund"
              ? `/v1/admin/advert-payments/${id}/refund-instructions/${instruction}/recover-event`
              : `/v1/admin/advert-payments/${id}/${copy.endpoint}`,
            "POST",
            { event_id: event.trim(), reason: reason.trim() },
          );
          setResult({ request, message: r.message });
          if (mode === "creation") recovered();
        } catch (e: any) {
          setResult({
            request,
            message: e.message || "Unable to retrieve the event.",
            error: true,
          });
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3>{copy.title}</h3>
      <p className="small">{copy.description}</p>
      {available ? (
        <>
          <label>
            Provider event reference
            <input
              aria-label="Provider event reference"
              value={event}
              onChange={(e) => setEvent(e.target.value)}
              placeholder="evt_…"
              pattern="evt_[A-Za-z0-9_]+"
              maxLength={255}
              required
              disabled={busy}
            />
          </label>
          <label>
            Reason for recovery
            <textarea
              aria-label="Reason for recovery"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              minLength={10}
              maxLength={500}
              required
              disabled={busy}
            />
          </label>
          <button
            className="button secondary"
            disabled={
              busy ||
              !/^evt_[A-Za-z0-9_]+$/.test(event.trim()) ||
              event.trim().length > 255 ||
              reason.trim().length < 10 ||
              reason.trim().length > 500
            }
          >
            {busy ? copy.busy : copy.action}
          </button>
        </>
      ) : (
        <p className="small muted">{copy.unavailable}</p>
      )}
      {result?.request === request && (
        <p role={result.error ? "alert" : "status"}>{result.message}</p>
      )}
    </form>
  );
}
function PaymentHistory({
  request,
  id,
}: {
  request: AdvertRequest;
  id: string;
}) {
  const [cursor, setCursor] = useState<Record<string, string>>({});
  const r = useAdvertResource(
    request,
    `/v1/advert-payments/${id}/history?${new URLSearchParams(cursor)}`,
  );
  return (
    <section className="panel padded stack">
      <h2>Payment updates</h2>
      {r.error ? (
        <p role="alert">{r.error}</p>
      ) : !r.data ? (
        <p role="status">Loading updates…</p>
      ) : (
        <>
          {!r.data.items.length && <p>No verified payment updates yet.</p>}
          {r.data.items.map((e: any) => (
            <div key={e.id} className="advert-timeline-row">
              <span className="advert-timeline-dot" />
              <div>
                <strong>{advertEventLabel(e.event_type)}</strong>
                <p className="small muted">
                  {advertWhen(e.received_at)}
                  {e.status !== "processed" ? ` · ${e.status}` : ""}
                </p>
                {e.error && (
                  <p className="small">{e.error.replaceAll("_", " ")}</p>
                )}
                {e.first_source && (
                  <p className="small muted">
                    First received via{" "}
                    {e.first_source === "provider_api"
                      ? "provider recovery"
                      : "webhook"}
                    .
                    {e.api_recovered_at &&
                      ` API verified: ${advertWhen(e.api_recovered_at)}.`}
                  </p>
                )}
              </div>
            </div>
          ))}
          <Paging
            data={r.data}
            move={(key, value) => setCursor({ [key]: value })}
          />
        </>
      )}
    </section>
  );
}
