import { useState } from "react";
import { AdvertRefundActionForm } from "./advert-refund-action";
import { View, Text, Pressable, ScrollView, StyleSheet } from "react-native";
import { router } from "expo-router";
import { randomUUID } from "expo-crypto";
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
import {
  FinanceAction as Action,
  FinanceField as Field,
  f,
} from "./finance-controls";

function Paging({
  data,
  move,
}: {
  data: any;
  move: (key: string, value: string) => void;
}) {
  return (
    <View style={f.stack}>
      <Text style={s.small}>{data.total} record(s)</Text>
      <View style={f.row}>
        <Action
          title="Previous"
          disabled={!data.previous_cursor}
          run={() => move("before", data.previous_cursor)}
        />
        <Action
          title="Next"
          disabled={!data.next_cursor}
          run={() => move("after", data.next_cursor)}
        />
      </View>
    </View>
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
  const r = useAdvertResource(
    request,
    `/v1/${finance ? "admin/" : ""}${events ? "advert-events" : "advert-payments"}?${new URLSearchParams({ q: query, filter, ...cursor })}`,
  );
  return (
    <View style={f.stack}>
      <View style={s.toolbar}>
        <Text accessibilityRole="header" style={[f.heading, s.toolbarTitle]}>
          {events ? "Advert payment events" : "Advert payments"}
        </Text>
        <Refresh run={r.refresh} />
      </View>
      <Text style={f.body}>
        {finance
          ? "Review advert payments and publication receipts."
          : "Your advert payments and receipts, all in one place."}
      </Text>
      <Field
        title={
          events
            ? "Search event or payment reference"
            : "Search advert or payment reference"
        }
        value={q}
        change={setQ}
      />
      <Action
        title="Search"
        run={() => {
          setQuery(q);
          setCursor({});
        }}
      />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={s.filters}
      >
        {(events ? advertEventFilters : advertOrderFilters).map(
          ([key, label]) => (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityState={{ selected: key === filter }}
              style={[s.chip, key === filter && s.selectedChip]}
              onPress={() => {
                setFilter(key);
                setCursor({});
              }}
            >
              <Text style={s.chipText}>{label}</Text>
            </Pressable>
          ),
        )}
      </ScrollView>
      {r.error ? (
        <Text accessibilityRole="alert" style={f.error}>
          {r.error}
        </Text>
      ) : !r.data ? (
        <Text style={f.body}>Loading payments…</Text>
      ) : (
        <>
          {!r.data.items.length && (
            <Text style={f.body}>
              No payments to show. Try another search or filter.
            </Text>
          )}
          {r.data.items.map((a: any) => (
            <View key={a.id} style={f.card}>
              {events ? (
                <>
                  <Text style={s.status}>{a.status}</Text>
                  {a.reclassified_at && (
                    <Text style={f.body}>
                      Previously ignored; matched to this advert on{" "}
                      {advertWhen(a.reclassified_at)}. Original receipt
                      retained. This does not confirm a refund.
                    </Text>
                  )}
                  <Text style={f.title}>{advertEventLabel(a.event_type)}</Text>
                  <Text style={f.body}>
                    {a.advert_title || "Unmatched payment"}
                  </Text>
                  <Text style={s.small}>{advertWhen(a.received_at)}</Text>
                  {!!a.error && (
                    <Text style={f.error}>{a.error.replaceAll("_", " ")}</Text>
                  )}
                  <Text selectable style={s.small}>
                    {a.provider_event_id}
                  </Text>
                  {a.advert_order_id ? (
                    <Action
                      title="View payment"
                      run={() =>
                        router.push(`/advert-payments/${a.advert_order_id}`)
                      }
                    />
                  ) : (
                    <Text style={f.body}>
                      Order mapping needs reconciliation.
                    </Text>
                  )}
                </>
              ) : (
                <>
                  <Text style={s.status}>{advertPaymentState(a).label}</Text>
                  <Text style={f.title}>{a.advert_title}</Text>
                  <Text style={s.amount}>{advertMoney(a.amount)}</Text>
                  <Text style={f.body}>
                    Period {a.target_cycle} · {a.duration_days} days
                  </Text>
                  <Text style={s.small}>{advertWhen(a.created_at)}</Text>
                  <Action
                    title="View payment"
                    run={() => router.push(`/advert-payments/${a.id}`)}
                  />
                </>
              )}
            </View>
          ))}
          <Paging
            data={r.data}
            move={(key, value) => setCursor({ [key]: value })}
          />
        </>
      )}
    </View>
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
    <View style={f.stack}>
      <View style={s.toolbar}>
        <Text accessibilityRole="header" style={[f.heading, s.toolbarTitle]}>
          Payment details
        </Text>
        <Refresh run={r.refresh} />
      </View>
      {r.error ? (
        <Text accessibilityRole="alert" style={f.error}>
          {r.error}
        </Text>
      ) : !r.data ? (
        <Text style={f.body}>Loading payment…</Text>
      ) : (
        <>
          <View style={s.hero}>
            <Text style={s.pill}>{advertPaymentState(r.data).label}</Text>
            <Text style={s.light}>Order total</Text>
            <Text style={s.heroAmount}>{advertMoney(r.data.amount)}</Text>
            <Text style={s.heroTitle}>{r.data.advert_title}</Text>
            <Text style={s.light}>{advertPaymentState(r.data).body}</Text>
          </View>
          <View style={f.card}>
            <Text style={f.title}>Advert period</Text>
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
              <View style={s.fact} key={label}>
                <Text style={s.small}>{label}</Text>
                <Text style={f.body}>{value}</Text>
              </View>
            ))}
            <Text style={s.small}>
              Ireland time. Publication history does not mean applications are
              still open.
            </Text>
            <Text selectable style={s.small}>
              Payment reference: {r.data.id}
            </Text>
            {!!r.data.receipt_id && (
              <Text selectable style={s.small}>
                Receipt: {r.data.receipt_id}
              </Text>
            )}
            {r.data.finance && (
              <>
                <Text style={f.title}>Finance review</Text>
                <Text style={f.body}>
                  {r.data.refunds?.evidence_hold
                    ? "Refund evidence needs finance review. No further refund can be requested until it is reconciled."
                    : r.data.review_reason?.replaceAll("_", " ") ||
                      "No reconciliation issue recorded."}
                </Text>
                {r.data.refunds?.evidence_hold && (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      router.push(`/finance?tab=advert_events&q=${id}`)
                    }
                    style={f.button}
                  >
                    <Text style={f.buttonText}>Review refund evidence</Text>
                  </Pressable>
                )}
                <Text selectable style={s.small}>
                  {r.data.provider_object_id || "No provider mapping"}
                </Text>
                <Text selectable style={s.small}>
                  {r.data.platform_id}
                </Text>
                {r.data.creation_reconciliation && (
                  <View style={f.stack}>
                    <Text style={f.title}>
                      Original payment mapping recovered
                    </Text>
                    <Text style={f.body}>
                      {advertWhen(r.data.creation_reconciliation.created_at)} ·{" "}
                      {r.data.creation_reconciliation.reason}
                    </Text>
                    <Text selectable style={s.small}>
                      Creation event:{" "}
                      {r.data.creation_reconciliation.provider_event_id}
                      {"\n"}Provider request:{" "}
                      {r.data.creation_reconciliation.provider_request_id}
                      {"\n"}Recovery receipt:{" "}
                      {r.data.creation_reconciliation.id}
                    </Text>
                    <Text style={f.body}>
                      Mapping recovery does not confirm payment or clear a
                      review hold.
                    </Text>
                  </View>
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
                  <View style={f.stack}>
                    <Text style={f.title}>Recent review decisions</Text>
                    {r.data.review_resolutions.map((receipt: any) => (
                      <View style={s.fact} key={receipt.id}>
                        <Text style={f.title}>
                          {receipt.outcome.replaceAll("_", " ")}
                        </Text>
                        <Text style={s.small}>
                          {advertWhen(receipt.created_at)} · Previous hold:{" "}
                          {receipt.prior_reason.replaceAll("_", " ")}
                        </Text>
                        <Text style={f.body}>{receipt.reason}</Text>
                        <Text selectable style={s.small}>
                          {receipt.provider_event_id}
                          {"\n"}Review receipt: {receipt.id}
                        </Text>
                      </View>
                    ))}
                    <Text style={s.small}>
                      Decisions record the outcome at that time. The status
                      above shows the current payment state.
                    </Text>
                  </View>
                )}
              </>
            )}
            {r.data.advert_href && (
              <Action
                title="View advert"
                run={() => router.push(r.data.advert_href)}
              />
            )}
            <Action
              title="Contact support"
              run={() => router.push("/support")}
            />
          </View>
          {(r.data.finance || !!r.data.refunds?.instruction_count) && (
            <View style={f.card}>
              <Text style={f.title}>Refund review</Text>
              <Text style={f.body}>
                Reserved for review:{" "}
                {advertMoney(r.data.refunds.reserved_amount)} · Provider
                confirmed: {advertMoney(r.data.refunds.refunded_amount)}
              </Text>
              <Text style={f.body}>
                {r.data.refunds.dispatch_unavailable_reason}
              </Text>
              {r.data.finance && (
                <>
                  <Text style={f.body}>
                    Available to refund:{" "}
                    {advertMoney(r.data.refunds.refundable_amount)}
                  </Text>
                  {!!r.data.refunds.unavailable_reason && (
                    <Text style={f.body}>
                      {r.data.refunds.unavailable_reason}
                    </Text>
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
              <Text style={s.small}>
                Refund instructions do not change the advert’s publication
                status.
              </Text>
            </View>
          )}
          <PaymentHistory
            key={`${id}:${r.data.review_version ?? r.data.status}`}
            request={request}
            id={id}
          />
        </>
      )}
      <Action
        title={
          r.data?.finance
            ? "Back to finance payments"
            : "All your advert payments"
        }
        run={() =>
          router.push(
            r.data?.finance
              ? "/finance?tab=advert_payments"
              : "/advert-payments",
          )
        }
      />
    </View>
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
    <Text accessibilityRole="alert" style={f.error}>
      {r.error}
    </Text>
  ) : !r.data ? (
    <Text style={f.body}>Loading refund history…</Text>
  ) : (
    <>
      {r.data.items.map((refund: any) => (
        <View style={s.fact} key={refund.id}>
          <Text style={f.title}>
            {advertMoney(refund.amount)} · {advertRefundLabel(refund.status)}
          </Text>
          <Text style={s.small}>{advertWhen(refund.updated_at)}</Text>
          {!!refund.reason && <Text style={f.body}>{refund.reason}</Text>}
          {!!refund.cancel_reason && (
            <Text style={f.body}>Cancellation: {refund.cancel_reason}</Text>
          )}
          <Text selectable style={s.small}>
            Instruction: {refund.id}
          </Text>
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
            <Text style={f.body}>
              Refund evidence reviewed on{" "}
              {advertWhen(refund.last_review.created_at)} ·{" "}
              {advertRefundLabel(refund.last_review.outcome)}.{" "}
              {refund.last_review.reason}
            </Text>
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
        </View>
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
  const r = useAdvertReview({ ...props, uuid: randomUUID });
  const copy = props.instruction ? advertRefundReviewCopy : advertReviewCopy;
  return (
    <View style={f.stack}>
      <Text style={f.title}>{copy.title}</Text>
      <Text style={f.body}>{copy.description}</Text>
      {props.available ? (
        <>
          <Field
            title="Review event reference"
            value={r.event}
            change={r.setEvent}
            maxLength={255}
            disabled={r.busy}
          />
          <Field
            title="Reason for review decision"
            value={r.reason}
            change={r.setReason}
            maxLength={500}
            multiline
            disabled={r.busy}
          />
          <Action
            title={
              r.busy
                ? "Verifying provider evidence…"
                : "Verify and process review"
            }
            disabled={r.disabled}
            run={() => void r.submit()}
          />
        </>
      ) : (
        <Text style={s.small}>{copy.unavailable}</Text>
      )}
      {r.result && (
        <Text
          accessibilityRole={r.result.error ? "alert" : undefined}
          style={r.result.error ? f.error : f.body}
        >
          {r.result.message}
        </Text>
      )}
    </View>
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
  const submit = async () => {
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
  };
  return (
    <View style={f.stack}>
      <Text style={f.title}>{copy.title}</Text>
      <Text style={f.body}>{copy.description}</Text>
      {available ? (
        <>
          <Field
            title="Provider event reference"
            value={event}
            change={setEvent}
            disabled={busy}
          />
          <Field
            title="Reason for recovery"
            value={reason}
            change={setReason}
            multiline
            disabled={busy}
          />
          <Action
            title={busy ? copy.busy : copy.action}
            disabled={
              busy ||
              !/^evt_[A-Za-z0-9_]+$/.test(event.trim()) ||
              event.trim().length > 255 ||
              reason.trim().length < 10 ||
              reason.trim().length > 500
            }
            run={() => void submit()}
          />
        </>
      ) : (
        <Text style={s.small}>{copy.unavailable}</Text>
      )}
      {result?.request === request && (
        <Text
          accessibilityRole={result.error ? "alert" : undefined}
          style={result.error ? f.error : f.body}
        >
          {result.message}
        </Text>
      )}
    </View>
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
    <View style={f.card}>
      <Text style={f.title}>Payment updates</Text>
      {r.error ? (
        <Text style={f.error} accessibilityRole="alert">
          {r.error}
        </Text>
      ) : !r.data ? (
        <Text style={f.body}>Loading updates…</Text>
      ) : (
        <>
          {!r.data.items.length && (
            <Text style={f.body}>No verified payment updates yet.</Text>
          )}
          {r.data.items.map((e: any) => (
            <View key={e.id} style={s.fact}>
              <Text style={f.title}>{advertEventLabel(e.event_type)}</Text>
              <Text style={s.small}>
                {advertWhen(e.received_at)}
                {e.status !== "processed" ? ` · ${e.status}` : ""}
              </Text>
              {e.error && (
                <Text style={f.body}>{e.error.replaceAll("_", " ")}</Text>
              )}
              {e.first_source && (
                <Text style={s.small}>
                  First received via{" "}
                  {e.first_source === "provider_api"
                    ? "provider recovery"
                    : "webhook"}
                  .
                  {e.api_recovered_at &&
                    ` API verified: ${advertWhen(e.api_recovered_at)}.`}
                </Text>
              )}
            </View>
          ))}
          <Paging
            data={r.data}
            move={(key, value) => setCursor({ [key]: value })}
          />
        </>
      )}
    </View>
  );
}
function Refresh({ run }: { run: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Refresh payment status"
      style={s.refresh}
      onPress={run}
    >
      <Text style={s.chipText}>Refresh</Text>
    </Pressable>
  );
}
const s = StyleSheet.create({
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  toolbarTitle: { flexShrink: 1 },
  refresh: {
    minHeight: 44,
    paddingHorizontal: 12,
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#DCE3DC",
    borderRadius: 10,
    backgroundColor: "white",
  },
  filters: { gap: 8, paddingVertical: 4 },
  chip: {
    minHeight: 44,
    paddingHorizontal: 15,
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#DCE3DC",
    borderRadius: 24,
    backgroundColor: "white",
  },
  selectedChip: { backgroundColor: "#E1FA57", borderColor: "#E1FA57" },
  chipText: { fontSize: 14, fontWeight: "700", color: "#172821" },
  small: { fontSize: 13, lineHeight: 19, color: "#65746b" },
  hero: { backgroundColor: "#172821", borderRadius: 18, padding: 22, gap: 12 },
  light: { color: "#D7E2DB", fontSize: 15, lineHeight: 22 },
  heroTitle: {
    fontSize: 25,
    lineHeight: 29,
    fontWeight: "800",
    color: "white",
  },
  heroAmount: { fontSize: 44, fontWeight: "900", color: "white" },
  pill: {
    alignSelf: "flex-start",
    backgroundColor: "#E1FA57",
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9,
    color: "#172821",
    fontWeight: "800",
  },
  status: { fontSize: 13, fontWeight: "800", color: "#176c47" },
  amount: { fontSize: 28, fontWeight: "800", color: "#172821" },
  fact: {
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: "#E4E9E5",
    gap: 4,
  },
});
