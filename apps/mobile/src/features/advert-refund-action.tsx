import { useState } from "react";
import { View, Text } from "react-native";
import { randomUUID } from "expo-crypto";
import { advertMoney } from "@pitchside/contracts/advert-payments";
import {
  advertRefundActions,
  type AdvertRefundAction,
} from "@pitchside/contracts/advert-refund-actions";
import {
  useAdvertRefundCommand,
  type AdvertRequest,
} from "@pitchside/contracts/use-advert-payments";
import {
  FinanceAction as Action,
  FinanceField as Field,
  f,
} from "./finance-controls";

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
  const r = useAdvertRefundCommand({ ...props, uuid: randomUUID });
  const copy = advertRefundActions[props.action];
  const needsReason = props.action === "record" || props.action === "cancel";
  if (!open)
    return (
      <Action
        title={copy.title}
        disabled={!props.available}
        run={() => setOpen(true)}
      />
    );
  return (
    <View style={f.card}>
      <Text accessibilityRole="header" style={f.title}>
        {copy.title}
      </Text>
      <Text style={f.body}>{copy.description}</Text>
      <Text style={f.label}>
        {props.action === "record"
          ? "Available to refund"
          : "Recorded refund amount"}
        :{" "}
        {advertMoney(
          props.action === "record" ? props.remaining || 0 : props.amount || 0,
        )}
      </Text>
      {props.action === "record" && (
        <Field
          title="Refund amount (EUR)"
          value={r.amount}
          change={r.setAmount}
          disabled={r.frozen}
          maxLength={11}
        />
      )}
      {needsReason && (
        <Field
          title="Reason for refund decision"
          value={r.reason}
          change={r.setReason}
          disabled={r.frozen}
          multiline
          maxLength={500}
        />
      )}
      {!!r.error && (
        <Text accessibilityRole="alert" style={f.error}>
          {r.error}
        </Text>
      )}
      {!!r.message && (
        <Text accessibilityRole="status" style={f.body}>
          {r.message}
        </Text>
      )}
      {r.retry && (
        <Text style={f.body}>
          The previous outcome may already be recorded. Retry uses the same
          instruction and unchanged details. Refresh the history before starting
          a different decision.
        </Text>
      )}
      <Action
        title={
          r.busy ? "Processing…" : r.retry ? "Retry same action" : copy.button
        }
        disabled={r.disabled}
        run={() => void r.submit()}
      />
      {r.retry ? (
        <Action
          title="Refresh payment history"
          disabled={r.busy}
          run={r.refresh}
        />
      ) : (
        <Action title="Close" disabled={r.busy} run={() => setOpen(false)} />
      )}
    </View>
  );
}
