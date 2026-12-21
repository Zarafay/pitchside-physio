import { useEffect, useRef, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { randomUUID } from "expo-crypto";
export type FinanceRequest = (
  path: string,
  method?: string,
  body?: any,
) => Promise<any>;
export const financeLabel = (v: string) => (v || "").replaceAll("_", " ");
export const financeMoney = (v: string | number) =>
  new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" }).format(
    Number(v) / 100,
  );
export function FinanceAction({
  title,
  run,
  disabled = false,
}: {
  title: string;
  run: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={run}
      style={[f.button, disabled && { opacity: 0.45 }]}
    >
      <Text style={f.buttonText}>{title}</Text>
    </Pressable>
  );
}
export function FinanceField({
  title,
  value,
  change,
  disabled = false,
  multiline = false,
  maxLength,
}: {
  title: string;
  value: string;
  change: (v: string) => void;
  disabled?: boolean;
  multiline?: boolean;
  maxLength?: number;
}) {
  return (
    <View style={f.stack}>
      <Text style={f.label}>{title}</Text>
      <TextInput
        accessibilityLabel={title}
        value={value}
        onChangeText={change}
        editable={!disabled}
        multiline={multiline}
        maxLength={maxLength ?? (multiline ? 2000 : 160)}
        autoCapitalize="none"
        style={[f.input, multiline && { minHeight: 88 }]}
      />
    </View>
  );
}
export function useFinanceResource(
  request: FinanceRequest,
  path: string | null,
) {
  const [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null);
  const key = `${path}:${revision}`;
  useEffect(() => {
    if (!path) return;
    let live = true;
    request(path)
      .then((data) => {
        if (live) setResult({ key, data });
      })
      .catch((e) => {
        if (live) setResult({ key, error: e.message });
      });
    return () => {
      live = false;
    };
  }, [request, path, key]);
  return {
    data: result?.key === key ? result.data : null,
    error: result?.key === key ? result.error : "",
    refresh: () => setRevision((n) => n + 1),
  };
}
export function FinanceRefunds({
  request,
  bookingId,
}: {
  request: FinanceRequest;
  bookingId: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View style={f.stack}>
      <FinanceAction
        title={open ? "Hide refund requests" : "Manage refund requests"}
        run={() => setOpen(!open)}
      />
      {open && <RefundPanel request={request} bookingId={bookingId} />}
    </View>
  );
}
function RefundPanel({
  request,
  bookingId,
}: {
  request: FinanceRequest;
  bookingId: string;
}) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]),
    [amount, setAmount] = useState(""),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [uncertain, setUncertain] = useState(false);
  const [retryReasons, setRetryReasons] = useState<Record<string, string>>({}),
    [candidates, setCandidates] = useState<Record<string, string>>({});
  const pending = useRef<any>(null),
    lock = useRef(false),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const before = cursors.at(-1),
    path = `/v1/admin/bookings/${bookingId}/refund-requests`,
    r = useFinanceResource(request, path + (before ? `?before=${before}` : "")),
    data = r.data;
  async function mutate(action: () => Promise<any>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (alive.current) {
        pending.current = null;
        setUncertain(false);
        setAmount("");
        setReason("");
        setCursors([null]);
        r.refresh();
        setNotice(
          "Instruction saved. Only verified provider updates confirm money returned. Cover and practitioner settlement remain under review.",
        );
      }
    } catch (e: any) {
      if (alive.current) {
        setError(
          e.message || "Response unavailable. Retry this same instruction.",
        );
        if ([400, 401, 403, 404, 409, 422].includes(e.status)) {
          pending.current = null;
          setUncertain(false);
          r.refresh();
        } else setUncertain(!!pending.current);
      }
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function submit() {
    if (!pending.current) {
      if (!/^\d+(\.\d{1,2})?$/.test(amount.trim())) {
        setError("Enter a euro amount with at most two decimal places.");
        return;
      }
      const [euros, cents = ""] = amount.trim().split("."),
        minor = Number(euros) * 100 + Number(cents.padEnd(2, "0"));
      if (
        !Number.isSafeInteger(minor) ||
        minor <= 0 ||
        minor > data.refundable_amount
      ) {
        setError("Enter an amount within the current refundable balance.");
        return;
      }
      pending.current = {
        request_id: randomUUID(),
        amount: minor,
        expected_remaining: data.refundable_amount,
        reason: reason.trim(),
      };
    }
    void mutate(() => request(path, "POST", pending.current));
  }
  return (
    <View style={f.card}>
      <Text style={f.title}>Refund requests</Text>
      <Text style={f.body}>
        A refund instruction does not cancel cover, resolve the case or settle
        the practitioner.
      </Text>
      <FinanceAction
        title="Refresh refund status"
        run={r.refresh}
        disabled={busy}
      />
      {!!(error || r.error) && (
        <Text accessibilityRole="alert" style={f.error}>
          {error || r.error}
        </Text>
      )}
      {!!notice && (
        <Text accessibilityLiveRegion="polite" style={f.body}>
          {notice}
        </Text>
      )}
      {!data ? (
        !r.error && <Text style={f.body}>Loading refund history…</Text>
      ) : (
        <>
          <Text style={f.label}>
            Remaining captured amount: {financeMoney(data.refundable_amount)}
          </Text>
          {!data.dispatch_enabled && (
            <Text style={f.body}>
              Local queue only. Saving an instruction will not contact Stripe.
            </Text>
          )}
          {!!data.unavailable_reason && (
            <Text style={f.body}>{data.unavailable_reason}</Text>
          )}
          {(data.can_request || uncertain) && (
            <>
              <FinanceField
                title="Refund amount (€)"
                value={amount}
                change={setAmount}
                disabled={busy || uncertain}
              />
              <FinanceField
                title="Internal refund reason"
                value={reason}
                change={setReason}
                disabled={busy || uncertain}
                multiline
              />
              {uncertain && (
                <Text accessibilityRole="alert" style={f.error}>
                  The response was interrupted. Retry this exact instruction; do
                  not create another refund.
                </Text>
              )}
              <FinanceAction
                title={
                  uncertain
                    ? "Retry same refund instruction"
                    : "Save test refund request"
                }
                run={submit}
                disabled={busy || (!uncertain && reason.trim().length < 10)}
              />
            </>
          )}
          {data.requests.map((item: any) => (
            <View style={f.card} key={item.id}>
              <Text style={f.label}>
                {financeMoney(item.amount)} · {financeLabel(item.status)}
              </Text>
              <Text style={f.body}>
                {item.attempts} dispatch attempt(s) ·{" "}
                {new Date(item.created_at).toLocaleString("en-IE", {
                  timeZone: "Europe/Dublin",
                })}
              </Text>
              <Text style={f.body}>{item.reason}</Text>
              {!!item.provider_refund_id && (
                <Text selectable style={f.body}>
                  {item.provider_refund_id}
                </Text>
              )}
              {!!item.error && (
                <Text style={f.error}>{financeLabel(item.error)}</Text>
              )}
              {item.status === "submitted" && (
                <Text style={f.body}>
                  Submitted to provider; waiting for a verified refund update.
                </Text>
              )}
              {item.status === "held" && (
                <>
                  {!item.provider_refund_id && (
                    <FinanceField
                      title="Existing Stripe refund ID (optional)"
                      value={candidates[item.id] || ""}
                      change={(v) =>
                        setCandidates({ ...candidates, [item.id]: v })
                      }
                      disabled={busy}
                    />
                  )}
                  <FinanceField
                    title="Reason for safe retry"
                    value={retryReasons[item.id] || ""}
                    change={(v) =>
                      setRetryReasons({ ...retryReasons, [item.id]: v })
                    }
                    disabled={busy}
                    multiline
                  />
                  <FinanceAction
                    title="Retry this held request"
                    disabled={
                      busy || (retryReasons[item.id] || "").trim().length < 10
                    }
                    run={() =>
                      void mutate(() =>
                        request(
                          `/v1/admin/refund-requests/${item.id}/retry`,
                          "POST",
                          {
                            reason: retryReasons[item.id].trim(),
                            ...(candidates[item.id]?.trim()
                              ? {
                                  provider_refund_id:
                                    candidates[item.id].trim(),
                                }
                              : {}),
                          },
                        ),
                      )
                    }
                  />
                </>
              )}
            </View>
          ))}
          {!data.requests.length && (
            <Text style={f.body}>No refund requests recorded.</Text>
          )}
          <FinanceAction
            title="Newer refund requests"
            disabled={busy || cursors.length === 1}
            run={() => setCursors((c) => c.slice(0, -1))}
          />
          <FinanceAction
            title="Older refund requests"
            disabled={busy || !data.next_cursor}
            run={() => setCursors((c) => [...c, data.next_cursor])}
          />
        </>
      )}
    </View>
  );
}
export function FinanceCancellation({
  request,
  bookingId,
}: {
  request: FinanceRequest;
  bookingId: string;
}) {
  const [open, setOpen] = useState(false),
    [reason, setReason] = useState(""),
    [candidate, setCandidate] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const lock = useRef(false),
    r = useFinanceResource(
      request,
      open ? `/v1/admin/bookings/${bookingId}/payment-cancellation` : null,
    ),
    item = r.data?.request;
  async function retry() {
    if (lock.current || !item) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await request(
        `/v1/admin/payment-cancellations/${item.id}/retry`,
        "POST",
        {
          revision: item.revision,
          reason: reason.trim(),
          ...(candidate.trim() ? { provider_intent_id: candidate.trim() } : {}),
        },
      );
      setReason("");
      setCandidate("");
    } catch (e: any) {
      setError(e.message);
    } finally {
      lock.current = false;
      setBusy(false);
      r.refresh();
    }
  }
  return (
    <View style={f.stack}>
      <FinanceAction
        title={open ? "Hide expired checkout" : "Review expired checkout"}
        run={() => setOpen(!open)}
      />
      {open && (
        <View style={f.card}>
          <Text style={f.title}>Expired checkout cancellation</Text>
          <Text style={f.body}>
            Cancel only the original unused payment for an expired reservation.
            This never creates a charge, refund or replacement booking.
          </Text>
          <FinanceAction
            title="Refresh cancellation status"
            run={r.refresh}
            disabled={busy}
          />
          {!!(error || r.error) && (
            <Text accessibilityRole="alert" style={f.error}>
              {error || r.error}
            </Text>
          )}
          {r.data && !r.data.dispatch_enabled && (
            <Text style={f.body}>
              Local queue only. Provider cancellation dispatch is disabled.
            </Text>
          )}
          {!r.data ? (
            !r.error && <Text style={f.body}>Loading cancellation status…</Text>
          ) : !item ? (
            <Text style={f.body}>
              No reservation-expiry cancellation recorded for this booking.
            </Text>
          ) : (
            <>
              <Text style={f.label}>
                {financeLabel(item.status)} · {item.attempts} dispatch
                attempt(s)
              </Text>
              {!!item.provider_object_id && (
                <Text selectable style={f.body}>
                  {item.provider_object_id}
                </Text>
              )}
              {!!item.error && (
                <Text style={f.error}>{financeLabel(item.error)}</Text>
              )}
              {item.status === "canceled" && (
                <Text style={f.body}>
                  Provider cancellation confirmed. The reservation remains
                  expired; no refund is implied.
                </Text>
              )}
              {item.status === "held" && (
                <>
                  {!item.provider_object_id && (
                    <FinanceField
                      title="Original Stripe payment intent ID"
                      value={candidate}
                      change={setCandidate}
                      disabled={busy}
                    />
                  )}
                  <FinanceField
                    title="Cancellation retry reason"
                    value={reason}
                    change={setReason}
                    disabled={busy}
                    multiline
                  />
                  <FinanceAction
                    title="Retry original cancellation"
                    run={() => void retry()}
                    disabled={
                      busy ||
                      reason.trim().length < 10 ||
                      (!item.provider_object_id &&
                        !/^pi_[A-Za-z0-9_]+$/.test(candidate.trim()))
                    }
                  />
                </>
              )}
            </>
          )}
        </View>
      )}
    </View>
  );
}
export const f = StyleSheet.create({
  stack: { gap: 12 },
  card: {
    gap: 12,
    padding: 18,
    borderWidth: 1,
    borderColor: "#DDE4D8",
    borderRadius: 16,
    backgroundColor: "#FFFFFF",
    marginBottom: 12,
  },
  heading: {
    fontSize: 29,
    lineHeight: 34,
    fontWeight: "800",
    letterSpacing: -0.6,
    color: "#15211D",
  },
  title: { fontSize: 20, lineHeight: 25, fontWeight: "800", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#56645D" },
  label: { fontSize: 14, lineHeight: 21, fontWeight: "700", color: "#15211D" },
  error: { fontSize: 14, lineHeight: 22, color: "#9B302C" },
  button: {
    minHeight: 46,
    padding: 13,
    borderRadius: 11,
    backgroundColor: "#173D2C",
    justifyContent: "center",
    alignItems: "center",
  },
  buttonText: {
    fontSize: 14,
    fontWeight: "700",
    color: "white",
    textAlign: "center",
  },
  input: {
    borderWidth: 1,
    borderColor: "#CBD4C5",
    borderRadius: 10,
    padding: 12,
    minHeight: 46,
    backgroundColor: "white",
    fontSize: 15,
    color: "#15211D",
  },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
