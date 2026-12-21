"use client";
import { useState } from "react";
import { advertMoney } from "@pitchside/contracts/advert-payments";
import {
  advertRefundActions,
  type AdvertRefundAction,
} from "@pitchside/contracts/advert-refund-actions";
import {
  useAdvertRefundCommand,
  type AdvertRequest,
} from "@pitchside/contracts/use-advert-payments";

export function AdvertRefundActionForm(props: {
  request: AdvertRequest;
  id: string;
  action: AdvertRefundAction;
  instruction?: string;
  revision?: number;
  remaining?: number;
  amount?: number;
  available: boolean;
  changed: () => void;
}) {
  const [open, setOpen] = useState(false);
  const r = useAdvertRefundCommand({
    ...props,
    uuid: () => crypto.randomUUID(),
  });
  const copy = advertRefundActions[props.action];
  const needsReason = props.action === "record" || props.action === "cancel";
  if (!open)
    return (
      <button
        className="button secondary"
        disabled={!props.available}
        onClick={() => setOpen(true)}
      >
        {copy.title}
      </button>
    );
  return (
    <form
      className="panel padded stack"
      aria-label={copy.title}
      onSubmit={(e) => {
        e.preventDefault();
        void r.submit();
      }}
    >
      <h3>{copy.title}</h3>
      <p>{copy.description}</p>
      <p>
        <strong>
          {props.action === "record"
            ? "Available to refund"
            : "Recorded refund amount"}
          :{" "}
          {advertMoney(
            props.action === "record"
              ? props.remaining || 0
              : props.amount || 0,
          )}
        </strong>
      </p>
      {props.action === "record" && (
        <label>
          Refund amount (EUR)
          <input
            aria-label="Refund amount (EUR)"
            inputMode="decimal"
            value={r.amount}
            onChange={(e) => r.setAmount(e.target.value)}
            disabled={r.frozen}
            maxLength={11}
            placeholder="15.00"
            required
          />
        </label>
      )}
      {needsReason && (
        <label>
          Reason for refund decision
          <textarea
            aria-label="Reason for refund decision"
            value={r.reason}
            onChange={(e) => r.setReason(e.target.value)}
            disabled={r.frozen}
            minLength={10}
            maxLength={500}
            required
          />
        </label>
      )}
      {r.error && <p role="alert">{r.error}</p>}
      {r.message && <p role="status">{r.message}</p>}
      {r.retry && (
        <p className="notice">
          The previous outcome may already be recorded. Retry uses the same
          instruction and unchanged details. Refresh the history before starting
          a different decision.
        </p>
      )}
      <div className="row wrap gap">
        <button className="button" disabled={r.disabled}>
          {r.busy ? "Processing…" : r.retry ? "Retry same action" : copy.button}
        </button>
        {r.retry ? (
          <button
            type="button"
            className="button secondary"
            disabled={r.busy}
            onClick={r.refresh}
          >
            Refresh payment history
          </button>
        ) : (
          <button
            type="button"
            className="button secondary"
            disabled={r.busy}
            onClick={() => setOpen(false)}
          >
            Close
          </button>
        )}
      </div>
    </form>
  );
}
