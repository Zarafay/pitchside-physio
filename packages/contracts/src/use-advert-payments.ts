import { useEffect, useRef, useState } from "react";
import {
  advertRefundCents,
  type AdvertRefundAction,
} from "@pitchside/contracts/advert-refund-actions";
import { advertRefundLabel } from "@pitchside/contracts/advert-payments";
export type AdvertRequest = (
  path: string,
  method?: string,
  body?: any,
) => Promise<any>;

export function useAdvertRefundCommand({
  request,
  id,
  action,
  instruction,
  revision,
  remaining,
  available,
  uuid,
  changed,
}: {
  request: AdvertRequest;
  id: string;
  action: AdvertRefundAction;
  instruction?: string;
  revision?: number;
  remaining?: number;
  available: boolean;
  uuid: () => string;
  changed: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const inflight = useRef(false);
  const pending = useRef<{
    request: AdvertRequest;
    scope: string;
    path: string;
    body: any;
  } | null>(null);
  const scope = `${id}:${instruction || ""}:${action}`;
  const retry =
    pending.current?.request === request && pending.current.scope === scope;
  const cents = advertRefundCents(amount);
  const needsReason = action === "record" || action === "cancel";
  const valid =
    (!needsReason ||
      (reason.trim().length >= 10 && reason.trim().length <= 500)) &&
    (action !== "record" || (cents !== null && cents <= (remaining || 0)));
  const submit = async () => {
    if (inflight.current || (!retry && (!available || !valid))) return;
    inflight.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (!retry) {
        const base = `/v1/admin/advert-payments/${id}/refund-instructions`;
        pending.current = {
          request,
          scope,
          path:
            action === "record"
              ? base
              : `${base}/${instruction}/${action === "cancel" ? "cancel" : "execute"}`,
          body:
            action === "record"
              ? {
                  request_id: uuid(),
                  amount: cents,
                  expected_remaining: remaining,
                  reason: reason.trim(),
                }
              : action === "cancel"
                ? {
                    command_id: uuid(),
                    expected_revision: revision,
                    reason: reason.trim(),
                  }
                : { expected_revision: revision, action },
        };
      }
      // Freeze the exact payload after an error. A fresh balance/revision from
      // background polling must not silently turn a retry into a new command.
      const command = pending.current!;
      const result = await request(command.path, "POST", command.body);
      pending.current = null;
      setMessage(result.message || advertRefundLabel(result.status));
      changed();
    } catch (e: any) {
      setError(
        e.message ||
          "Outcome not confirmed. Retry this same action, or refresh the payment history before making another decision.",
      );
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  };
  return {
    amount,
    setAmount,
    reason,
    setReason,
    busy,
    error,
    message,
    frozen: busy || retry,
    disabled: busy || (!retry && (!available || !valid)),
    retry,
    submit,
    refresh: () => {
      if (!inflight.current) {
        pending.current = null;
        changed();
      }
    },
  };
}

export const advertReviewCopy = {
  title: "Resolve a payment hold",
  description:
    "Choose an existing event receipt that matches the provider’s current payment state. We verify both before processing it again. A valid payment may still need a separate publication review.",
  unavailable:
    "This hold is not eligible for evidence review, or provider review is not configured. Restore missing mappings first. Captured or mismatched payments need a separate finance action.",
};
export const advertRefundReviewCopy = {
  title: "Resolve a refund hold",
  description:
    "Choose an existing refund event that matches the provider’s current refund state. We verify the original instruction, event and current refund before reconciling. This never sends a new refund.",
  unavailable:
    "Provider refund review is not configured. Missing instructions, conflicting amounts and recorded successful refunds need separate investigation.",
};

// Retain the exact command on an uncertain response. A synchronous lock also
// prevents two presses before React has rendered the disabled state.
export function useAdvertReview({
  request,
  id,
  revision,
  available,
  uuid,
  resolved,
  instruction,
}: {
  request: AdvertRequest;
  id: string;
  revision: number;
  available: boolean;
  uuid: () => string;
  resolved: () => void;
  instruction?: string;
}) {
  const [event, setEvent] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{
    request: AdvertRequest;
    id: string;
    message: string;
    error?: boolean;
  } | null>(null);
  const inflight = useRef(false);
  const previous = useRef<{
    request: AdvertRequest;
    fingerprint: string;
    command: string;
  } | null>(null);
  const valid =
    /^evt_[A-Za-z0-9_]+$/.test(event.trim()) &&
    event.trim().length <= 255 &&
    reason.trim().length >= 10 &&
    reason.trim().length <= 500;
  const submit = async () => {
    if (inflight.current || !available || !valid) return;
    inflight.current = true;
    setBusy(true);
    setResult(null);
    try {
      const payload = {
        expected_revision: revision,
        event_id: event.trim(),
        reason: reason.trim(),
      };
      const fingerprint = JSON.stringify({ id, instruction, ...payload });
      if (
        previous.current?.request !== request ||
        previous.current.fingerprint !== fingerprint
      )
        previous.current = { request, fingerprint, command: uuid() };
      const response = await request(
        instruction
          ? `/v1/admin/advert-payments/${id}/refund-instructions/${instruction}/resolve-review`
          : `/v1/admin/advert-payments/${id}/resolve-review`,
        "POST",
        { ...payload, command_id: previous.current.command },
      );
      setResult({
        request,
        id: `${id}:${instruction || ""}`,
        message: response.message,
      });
      resolved();
    } catch (e: any) {
      setResult({
        request,
        id: `${id}:${instruction || ""}`,
        message:
          e.message ||
          "Unable to process the review. Retry with the same details or refresh the payment status.",
        error: true,
      });
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  };
  return {
    event,
    setEvent,
    reason,
    setReason,
    busy,
    disabled: busy || !available || !valid,
    submit,
    result:
      result?.request === request && result.id === `${id}:${instruction || ""}`
        ? result
        : null,
  };
}
// Clear old protected content on route/session changes or any failed refresh.
export function useAdvertResource(request: AdvertRequest, path: string) {
  const [revision, setRevision] = useState(0),
    [result, setResult] = useState<any>(null);
  useEffect(() => {
    let alive = true,
      inflight = false;
    const load = async () => {
      if (inflight) return;
      inflight = true;
      try {
        const data = await request(path);
        if (alive) setResult({ request, path, revision, data });
      } catch (e: any) {
        if (alive)
          setResult({
            request,
            path,
            revision,
            error: e.message || "Unable to load payment records.",
          });
      } finally {
        inflight = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [request, path, revision]);
  const current =
    result?.request === request &&
    result?.path === path &&
    result?.revision === revision;
  return {
    data: current ? result.data : null,
    error: current ? result.error : "",
    refresh: () => setRevision((n) => n + 1),
  };
}
