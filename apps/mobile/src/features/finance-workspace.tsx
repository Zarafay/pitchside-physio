import { AdvertPayments } from "./advert-payments";
import { useEffect, useRef, useState, type ElementRef } from "react";
import { View, Text, ScrollView } from "react-native";
import { router } from "expo-router";
import {
  financeTabs,
  useFinanceAccess,
} from "@pitchside/contracts/use-finance-access";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import { useSession } from "../components/session";
import { saveCaseFile } from "./case-file-device";
import { Transfers } from "./transfers";
import { ConnectOperations } from "./connect-operations";
import { BankPayouts } from "./bank-payouts";
import {
  FinanceAction as Action,
  FinanceField as Field,
  FinanceRefunds,
  FinanceCancellation,
  useFinanceResource,
  financeMoney as money,
  financeLabel as label,
  f,
  type FinanceRequest,
} from "./finance-controls";

export function FinanceWorkspace({
  request,
  initialTab = "summary",
  initialQuery = "",
}: {
  request: FinanceRequest;
  initialTab?: string;
  initialQuery?: string;
}) {
  const access = useFinanceAccess(request),
    tab = financeTabs.some(([key]) => key === initialTab)
      ? initialTab
      : "summary";
  const tabs = useRef<ElementRef<typeof ScrollView>>(null),
    tabOffsets = useRef<Record<string, number>>({});
  useEffect(() => {
    tabs.current?.scrollTo({
      x: tabOffsets.current[tab] || 0,
      animated: false,
    });
  }, [tab]);
  return (
    <View style={f.stack}>
      <Text accessibilityRole="header" style={f.heading}>
        Finance workspace
      </Text>
      <Text style={f.body}>
        Review payments, refunds and practitioner settlement.
      </Text>
      <Action title="Refresh access" run={() => void access.refresh()} />
      {!!access.error && (
        <Text accessibilityRole="alert" style={f.error}>
          {access.error}
        </Text>
      )}
      {!access.ready ? (
        !access.error && <Text style={f.body}>Checking finance access…</Text>
      ) : (
        <>
          <ScrollView
            ref={tabs}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={f.row}
            onContentSizeChange={() =>
              tabs.current?.scrollTo({
                x: tabOffsets.current[tab] || 0,
                animated: false,
              })
            }
          >
            {financeTabs.map(([key, title]) => (
              <View
                key={key}
                onLayout={(e) => {
                  tabOffsets.current[key] = e.nativeEvent.layout.x;
                  if (key === tab)
                    tabs.current?.scrollTo({
                      x: e.nativeEvent.layout.x,
                      animated: false,
                    });
                }}
              >
                <Action
                  title={title}
                  disabled={tab === key}
                  run={() => router.replace(`/finance?tab=${key}`)}
                />
              </View>
            ))}
          </ScrollView>
          {tab === "summary" ? (
            <Summary request={access.request} />
          ) : ["advert_payments", "advert_events"].includes(tab) ? (
            <AdvertPayments
              key={tab + initialQuery}
              request={access.request}
              finance
              events={tab === "advert_events"}
              initialQuery={initialQuery}
            />
          ) : ["advert_recovery", "advert_refund_recovery"].includes(tab) ? (
            <Recovery
              key={tab}
              refund={tab === "advert_refund_recovery"}
              request={access.request}
              advert
              initialQuery={initialQuery}
            />
          ) : tab === "transfers" ? (
            <Transfers request={access.request} initialQuery={initialQuery} />
          ) : tab === "connect_accounts" ? (
            <ConnectOperations request={access.request} />
          ) : tab === "bank_payouts" ? (
            <BankPayouts request={access.request} administrator />
          ) : (
            <>
              {tab === "provider_events" && (
                <Recovery request={access.request} />
              )}
              <Records
                key={tab + initialQuery}
                request={access.request}
                tab={tab}
                initialQuery={initialQuery}
              />
            </>
          )}
        </>
      )}
    </View>
  );
}
function Summary({ request }: { request: FinanceRequest }) {
  const r = useFinanceResource(request, "/v1/admin/finance/summary"),
    { isCurrentSession } = useSession();
  const [from, setFrom] = useState(""),
    [to, setTo] = useState(""),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const lock = useRef(false);
  async function download() {
    if (lock.current) return;
    if ([from, to].some((x) => x && !/^\d{4}-\d{2}-\d{2}$/.test(x))) {
      setNotice("Use YYYY-MM-DD dates, or leave them empty.");
      return;
    }
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      const bytes = await request(
        `/v1/admin/finance/export?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) })}`,
      );
      const result = await saveCaseFile(
        bytes,
        "pitchside-financial-ledger.csv",
        "text/csv",
        isCurrentSession,
      );
      setNotice(
        result === "cancelled"
          ? "Export cancelled."
          : result === "saved"
            ? "Financial ledger saved."
            : "Save or share the ledger from the device sheet.",
      );
    } catch (e: any) {
      setNotice(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <View style={f.stack}>
      <Text style={f.title}>Payments & revenue</Text>
      <Text style={f.body}>
        Gross recorded amounts in EUR. Refunds are separate; processing charges
        and net revenue need provider reconciliation.
      </Text>
      {!!r.error && (
        <Text accessibilityRole="alert" style={f.error}>
          {r.error}
        </Text>
      )}
      {!r.data && !r.error && (
        <Text style={f.body}>Loading financial summary…</Text>
      )}
      {r.data?.finance.map((item: any) => (
        <View key={item.provider} style={f.card}>
          <Text style={f.title}>
            {item.provider === "local_simulator"
              ? "Local simulation"
              : "Stripe test ledger"}
          </Text>
          {[
            ["Gross booking payments", item.booking_gross_minor],
            ["Gross platform fees", item.platform_fees_gross_minor],
            ["Gross advertisement payments", item.advert_gross_minor],
            ["Recorded refunds", item.refunds_minor],
            ["Recorded payouts", item.payouts_minor],
          ].map(([title, value]) => (
            <View key={title} style={f.stack}>
              <Text style={f.body}>{title}</Text>
              <Text style={f.label}>{money(value)}</Text>
            </View>
          ))}
        </View>
      ))}
      {r.data?.finance.length === 0 && (
        <Text style={f.body}>No financial entries recorded.</Text>
      )}
      <View style={f.card}>
        <Text style={f.title}>Export financial ledger</Text>
        <Text style={f.body}>
          CSV amounts are in cents. Date filters use transaction time in
          Ireland; up to 10,000 entries per export.
        </Text>
        <Field
          title="Transaction date from (YYYY-MM-DD)"
          value={from}
          change={setFrom}
          disabled={busy}
        />
        <Field
          title="Transaction date to (YYYY-MM-DD)"
          value={to}
          change={setTo}
          disabled={busy}
        />
        <Action
          title={busy ? "Preparing export…" : "Download CSV"}
          run={() => void download()}
          disabled={busy}
        />
        {!!notice && (
          <Text accessibilityLiveRegion="polite" style={f.body}>
            {notice}
          </Text>
        )}
      </View>
    </View>
  );
}
function Records({
  request,
  tab,
  initialQuery,
}: {
  request: FinanceRequest;
  tab: string;
  initialQuery: string;
}) {
  const [draft, setDraft] = useState(initialQuery),
    [query, setQuery] = useState(initialQuery),
    [page, setPage] = useState(1),
    [cursor, setCursor] = useState<Record<string, string>>({}),
    [filter, setFilter] = useState("all");
  const queue = tab === "payments" || tab === "provider_events" ? tab : null;
  const path =
    tab === "bookings"
      ? `/v1/admin/bookings?${new URLSearchParams({ q: query, page: String(page) })}`
      : `/v1/admin/${queue ? "queues/" + queue : "finance/disputes"}?${new URLSearchParams({ q: query, filter, ...cursor })}`;
  const r = useFinanceResource(request, path),
    data = r.data;
  return (
    <View style={f.stack}>
      <Field title={`Search ${label(tab)}`} value={draft} change={setDraft} />
      <Action
        title="Search records"
        run={() => {
          setQuery(draft.trim());
          setPage(1);
          setCursor({});
          r.refresh();
        }}
      />
      {queue && (
        <View style={f.row}>
          {adminQueueDefinitions[queue].filters.map(([value, title]) => (
            <Action
              key={value}
              title={title}
              disabled={filter === value}
              run={() => {
                setFilter(value);
                setCursor({});
              }}
            />
          ))}
        </View>
      )}
      <Action title="Refresh records" run={r.refresh} />
      {!!r.error && (
        <Text accessibilityRole="alert" style={f.error}>
          {r.error}
        </Text>
      )}
      {!data && !r.error && <Text style={f.body}>Loading records…</Text>}
      {data && (
        <>
          <Text accessibilityLiveRegion="polite" style={f.body}>
            {data.total} matching records · {data.items.length} shown
          </Text>
          {data.reset_required && (
            <Action
              title="Records changed — return to first page"
              run={() => {
                setPage(1);
                setCursor({});
              }}
            />
          )}
          {!data.items.length && (
            <Text style={f.body}>No matching records.</Text>
          )}
          {data.items.map((item: any) => (
            <View style={f.card} key={item.id}>
              <Text style={f.title}>
                {item.title || label(item.event_type)}
              </Text>
              <Text style={f.label}>{label(item.status)}</Text>
              <Text selectable style={f.body}>
                {item.booking_id || item.id}
              </Text>
              {tab === "bookings" ? (
                <>
                  <Text style={f.body}>
                    {item.organiser} · {item.practitioner}
                  </Text>
                  <Text style={f.body}>
                    {money(Number(item.fee) + Number(item.platform_fee))} ·{" "}
                    {label(item.payment_status)} ·{" "}
                    {label(item.payment_provider)}
                  </Text>
                  {item.payment_provider === "stripe_test" ? (
                    <>
                      <FinanceRefunds request={request} bookingId={item.id} />
                      <FinanceCancellation
                        request={request}
                        bookingId={item.id}
                      />
                    </>
                  ) : (
                    <Text style={f.body}>
                      Local simulated booking; no provider refund instruction
                      available.
                    </Text>
                  )}
                </>
              ) : tab === "disputes" ? (
                <>
                  <Text style={f.body}>
                    {money(item.amount)} · {item.currency?.toUpperCase()} ·{" "}
                    {label(item.evidence_deadline_state)}
                  </Text>
                  {!!item.evidence_due_at && (
                    <Text style={f.body}>
                      Evidence due{" "}
                      {new Date(item.evidence_due_at).toLocaleString("en-IE", {
                        timeZone: "Europe/Dublin",
                      })}{" "}
                      (Ireland time)
                    </Text>
                  )}
                  {!!item.balance_review_reason && (
                    <Text style={f.error}>
                      {label(item.balance_review_reason)}
                    </Text>
                  )}
                  <Balances request={request} caseId={item.id} />
                  <Action
                    title="Review booking payments"
                    run={() =>
                      router.push(
                        `/finance?tab=bookings&q=${encodeURIComponent(item.booking_id)}`,
                      )
                    }
                  />
                </>
              ) : tab === "payments" ? (
                <>
                  <Text style={f.body}>
                    {money(item.amount)} · {item.currency?.toUpperCase()}
                  </Text>
                  {!!item.review_reason && (
                    <Text style={f.error}>{label(item.review_reason)}</Text>
                  )}
                  {!!item.provider_object_id && (
                    <Text selectable style={f.body}>
                      {item.provider_object_id}
                    </Text>
                  )}
                  <FinanceRefunds
                    request={request}
                    bookingId={item.booking_id}
                  />
                  <FinanceCancellation
                    request={request}
                    bookingId={item.booking_id}
                  />
                </>
              ) : (
                <>
                  <Text style={f.body}>
                    {item.attempts} processing attempt(s)
                  </Text>
                  <Text selectable style={f.body}>
                    {item.object_id}
                  </Text>
                  {!!item.error && (
                    <Text style={f.error}>{label(item.error)}</Text>
                  )}
                  <Text style={f.body}>
                    Review provider evidence before changing cover or
                    settlement.
                  </Text>
                </>
              )}
            </View>
          ))}
          <Action
            title="Previous page"
            disabled={tab === "bookings" ? page === 1 : !data.previous_cursor}
            run={() =>
              tab === "bookings"
                ? setPage((n) => n - 1)
                : setCursor({ before: data.previous_cursor })
            }
          />
          <Action
            title="Next page"
            disabled={
              tab === "bookings"
                ? page * data.page_size >= data.total
                : !data.next_cursor
            }
            run={() =>
              tab === "bookings"
                ? setPage((n) => n + 1)
                : setCursor({ after: data.next_cursor })
            }
          />
        </>
      )}
    </View>
  );
}
function Recovery({
  request,
  advert = false,
  refund = false,
  initialQuery = "",
}: {
  request: FinanceRequest;
  advert?: boolean;
  refund?: boolean;
  initialQuery?: string;
}) {
  const base = refund
    ? "/v1/admin/advert-refund-recovery"
    : advert
      ? "/v1/admin/advert-recovery"
      : "/v1/admin/provider-recovery";
  const r = useFinanceResource(
      request,
      base +
        (advert && initialQuery
          ? `?q=${encodeURIComponent(initialQuery)}`
          : ""),
    ),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const lock = useRef(false);
  async function retry(id: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await request(`${base}/${id}/retry`, "POST", {
        reason,
      });
      setReason("");
      r.refresh();
    } catch (e: any) {
      setError(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <View style={f.card}>
      <Text style={f.title}>
        {refund
          ? "Advert refund recovery"
          : advert
            ? "Advert event recovery"
            : "Provider event recovery"}
      </Text>
      <Text style={f.body}>
        Check for missing provider updates. An imported scan does not confirm
        settlement or resolve held cases.{" "}
        {advert && initialQuery ? "Linked scan." : "Latest 10 scans."}
      </Text>
      <Action title="Refresh recovery status" run={r.refresh} disabled={busy} />
      {!!(error || r.error) && (
        <Text accessibilityRole="alert" style={f.error}>
          {error || r.error}
        </Text>
      )}
      {r.data && (
        <>
          <Text style={f.body}>
            {r.data.enabled
              ? "Sandbox recovery enabled."
              : "Recovery disabled. Queued retries wait for sandbox configuration."}
          </Text>
          {!r.data.runs.length && (
            <Text style={f.body}>No recovery scans recorded.</Text>
          )}
          {r.data.runs.map((item: any) => (
            <View key={item.id} style={f.card}>
              <Text style={f.label}>
                {item.status === "succeeded"
                  ? "Scan imported"
                  : label(item.status)}
              </Text>
              <Text style={f.body}>
                {new Date(Number(item.window_start) * 1000).toLocaleString(
                  "en-IE",
                  { timeZone: "Europe/Dublin" },
                )}{" "}
                to{" "}
                {new Date(Number(item.window_end) * 1000).toLocaleString(
                  "en-IE",
                  { timeZone: "Europe/Dublin" },
                )}{" "}
                (Ireland time)
              </Text>
              <Text style={f.body}>
                {item.pages} pages · {item.events_seen} events checked
                {advert &&
                  ` · ${item.events_imported} advert receipts imported`}
              </Text>
              {!!item.error && <Text style={f.error}>{label(item.error)}</Text>}
              {item.status === "failed" && (
                <>
                  <Field
                    title="Recovery retry reason"
                    value={reason}
                    change={setReason}
                    disabled={busy}
                    multiline
                  />
                  <Action
                    title="Queue recovery retry"
                    disabled={
                      busy || reason.trim().length < 10 || reason.length > 1000
                    }
                    run={() => void retry(item.id)}
                  />
                </>
              )}
            </View>
          ))}
        </>
      )}
    </View>
  );
}
function journalAmount(value: string, currency: string) {
  if (currency !== "eur")
    return `${value} ${currency.toUpperCase()} minor units`;
  const n = BigInt(value),
    absolute = n < BigInt(0) ? -n : n;
  return `${n < BigInt(0) ? "−" : ""}€${(absolute / BigInt(100)).toLocaleString("en-IE")}.${String(absolute % BigInt(100)).padStart(2, "0")}`;
}
function Balances({
  request,
  caseId,
}: {
  request: FinanceRequest;
  caseId: string;
}) {
  const [open, setOpen] = useState(false),
    [cursor, setCursor] = useState("");
  const r = useFinanceResource(
      request,
      open
        ? `/v1/admin/cases/${caseId}/provider-balances${cursor ? "?" + cursor : ""}`
        : null,
    ),
    data = r.data;
  return (
    <View style={f.stack}>
      <Action
        title={
          open
            ? "Hide provider balance journal"
            : "Review provider balance journal"
        }
        run={() => setOpen(!open)}
      />
      {open && (
        <View style={f.card}>
          <Text style={f.title}>Recorded provider movements</Text>
          <Text style={f.body}>
            Historical evidence only; missing entries do not mean zero movement.
            This journal does not confirm the current available balance or
            authorise a refund or payout.
          </Text>
          <Action title="Refresh journal" run={r.refresh} />
          {!!r.error && (
            <Text accessibilityRole="alert" style={f.error}>
              {r.error}
            </Text>
          )}
          {data && (
            <>
              {!!data.review_reason && (
                <Text style={f.error}>{label(data.review_reason)}</Text>
              )}
              {data.reset_required && (
                <Action
                  title="Journal changed — return to first page"
                  run={() => setCursor("")}
                />
              )}
              {data.totals.map((item: any) => (
                <View key={item.currency} style={f.stack}>
                  <Text style={f.label}>
                    {item.currency.toUpperCase()} · {item.entries} entries
                  </Text>
                  <Text style={f.body}>
                    Gross {journalAmount(item.amount, item.currency)} · Fees{" "}
                    {journalAmount(item.fee, item.currency)} · Net{" "}
                    {journalAmount(item.net, item.currency)}
                  </Text>
                </View>
              ))}
              <Text style={f.body}>
                {data.total} movements · Up to {data.page_size} per page
              </Text>
              {data.items.map((item: any) => (
                <View key={item.id} style={f.card}>
                  <Text style={f.label}>
                    {item.reporting_category === "dispute"
                      ? "Withdrawal"
                      : "Reinstatement"}
                  </Text>
                  <Text style={f.body}>
                    {new Date(
                      Number(item.provider_created) * 1000,
                    ).toLocaleString("en-IE", {
                      timeZone: "Europe/Dublin",
                    })}{" "}
                    (Ireland time)
                  </Text>
                  <Text style={f.body}>
                    Gross {journalAmount(item.amount, item.currency)} · Fees{" "}
                    {journalAmount(item.fee, item.currency)} · Net{" "}
                    {journalAmount(item.net, item.currency)}
                  </Text>
                  <Text selectable style={f.body}>
                    {item.id} · {label(item.observed_status)}
                  </Text>
                </View>
              ))}
              <Action
                title="Previous journal page"
                disabled={!data.previous_cursor}
                run={() =>
                  setCursor(
                    "before=" + encodeURIComponent(data.previous_cursor),
                  )
                }
              />
              <Action
                title="Next journal page"
                disabled={!data.next_cursor}
                run={() =>
                  setCursor("after=" + encodeURIComponent(data.next_cursor))
                }
              />
            </>
          )}
        </View>
      )}
    </View>
  );
}
