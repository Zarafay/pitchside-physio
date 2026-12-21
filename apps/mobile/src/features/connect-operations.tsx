import { useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import * as Crypto from "expo-crypto";
import { adminQueueDefinitions } from "@pitchside/contracts/admin-queues";
import {
  useConnectOperations,
  useConnectHistory,
  connectActions,
  connectReasons,
} from "@pitchside/contracts/use-connect-operations";
import { supportDateTime } from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
function Button({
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
      style={[s.button, disabled && { opacity: 0.4 }]}
    >
      <Text style={s.buttonText}>{title}</Text>
    </Pressable>
  );
}
function History({ request, id }: { request: Request; id: string }) {
  const h = useConnectHistory(request, id);
  return (
    <View style={s.stack}>
      <Text style={s.heading}>Recovery history</Text>
      {!!h.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {h.error}
        </Text>
      )}
      {!h.data && !h.error && <Text>Loading history…</Text>}
      {h.data?.items.length === 0 && <Text>No recovery actions recorded.</Text>}
      {h.data?.items.map((e: any) => (
        <Text key={e.id} style={s.body}>
          {supportDateTime(e.created_at)} · {e.outcome}
          {"\n"}
          {e.reason.replaceAll("_", " ")}
        </Text>
      ))}
      {!!h.data?.reset_required && (
        <Text>History changed. Refresh history.</Text>
      )}
      <Button title="Refresh history" run={h.refresh} />
      <Button
        title="Previous actions"
        disabled={!h.data?.previous_cursor}
        run={() => h.page("before", h.data.previous_cursor)}
      />
      <Button
        title="Next actions"
        disabled={!h.data?.next_cursor}
        run={() => h.page("after", h.data.next_cursor)}
      />
    </View>
  );
}
export function ConnectOperations({ request }: { request: Request }) {
  const r = useConnectOperations(request, Crypto.randomUUID);
  const [q, setQ] = useState(""),
    [candidate, setCandidate] = useState<Record<string, string>>({}),
    [reason, setReason] = useState<Record<string, string>>({}),
    [history, setHistory] = useState<string | null>(null);
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        Payout accounts
      </Text>
      <Text style={s.body}>
        Recover an unconfirmed setup or retry a failed provider refresh. Linking
        needs exact provider verification; it never creates another account or
        approves payouts.
      </Text>
      <Text style={s.body}>
        Local sandbox · Reconciliation needs configured Stripe test credentials.
      </Text>
      <TextInput
        accessibilityLabel="Name or local account reference"
        placeholder="Name or local reference"
        value={q}
        maxLength={160}
        onChangeText={setQ}
        style={s.input}
      />
      <Button
        title="Search accounts"
        run={() => r.search(q, r.filter)}
        disabled={r.busy}
      />
      <View style={s.filters}>
        {adminQueueDefinitions.connect_accounts.filters.map(([v, t]) => (
          <Button
            key={v}
            title={t}
            run={() => r.search(q, v)}
            disabled={r.busy || r.filter === v}
          />
        ))}
      </View>
      <Button title="Refresh accounts" run={r.refresh} disabled={r.busy} />
      {!!r.error && (
        <Text accessibilityRole="alert" style={s.error}>
          {r.error}
        </Text>
      )}
      {!!r.notice && (
        <Text accessibilityLiveRegion="polite" style={s.body}>
          {r.notice}
        </Text>
      )}
      {!r.data && !r.error && <Text>Loading payout accounts…</Text>}
      {!!r.data && (
        <Text style={s.body}>
          {r.data.total} matching accounts · {r.data.items.length} shown
        </Text>
      )}
      {r.data?.items.length === 0 && (
        <Text>
          No payout accounts in this view. Change the filter or clear your
          search.
        </Text>
      )}
      {r.data?.items.map((a: any) => (
        <View key={a.id} style={s.card}>
          <Text style={s.heading}>
            {a.full_name} · {a.linked ? "Account linked" : "Setup unconfirmed"}
          </Text>
          <Text selectable style={s.body}>
            Local reference: {a.id}
          </Text>
          <Text style={s.body}>
            {a.current
              ? `Provider status: ${a.state.replaceAll("_", " ")}`
              : "Provider status needs verification"}
            {"\n"}Last checked{" "}
            {a.checked_at ? supportDateTime(a.checked_at) : "Not checked yet"}
          </Text>
          <Text style={s.body}>
            {a.sync_attempts}/6 automatic attempts · {a.retry_count}/3 manual
            retries
          </Text>
          {!!(a.create_error || a.sync_error) && (
            <Text style={s.body}>
              Review: {(a.create_error || a.sync_error).replaceAll("_", " ")}
            </Text>
          )}
          {connectActions(a).includes("reconcile") && (
            <>
              <Text style={s.heading}>Provider account reference</Text>
              <TextInput
                accessibilityLabel={`Provider account reference ${a.id}`}
                placeholder="acct_…"
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={128}
                editable={!r.busy}
                value={candidate[a.id] || ""}
                onChangeText={(v) => setCandidate((p) => ({ ...p, [a.id]: v }))}
                style={s.input}
              />
              <Text style={s.body}>
                Use the account found in the provider dashboard. Its original
                setup reference must match.
              </Text>
              <Button
                title="Verify and link existing account"
                disabled={
                  r.busy || !/^acct_[A-Za-z0-9_]+$/.test(candidate[a.id] || "")
                }
                run={() => {
                  setHistory(null);
                  void r.act(
                    a,
                    "reconcile",
                    "provider_dashboard_review",
                    candidate[a.id],
                  );
                }}
              />
            </>
          )}
          {connectActions(a).includes("retry") && (
            <>
              <Text style={s.heading}>Retry reason</Text>
              {connectReasons.map(([v, t]) => (
                <Pressable
                  key={v}
                  accessibilityRole="radio"
                  accessibilityState={{
                    checked:
                      (reason[a.id] || "transient_provider_failure") === v,
                    disabled: r.busy,
                  }}
                  disabled={r.busy}
                  onPress={() => setReason((p) => ({ ...p, [a.id]: v }))}
                  style={s.reason}
                >
                  <Text style={s.body}>
                    {(reason[a.id] || "transient_provider_failure") === v
                      ? "● "
                      : "○ "}
                    {t}
                  </Text>
                </Pressable>
              ))}
              <Button
                title="Retry provider refresh"
                disabled={r.busy}
                run={() => {
                  setHistory(null);
                  void r.act(
                    a,
                    "retry",
                    reason[a.id] || "transient_provider_failure",
                  );
                }}
              />
            </>
          )}
          <Button
            title={
              history === a.id
                ? "Hide recovery history"
                : "View recovery history"
            }
            disabled={r.busy}
            run={() => setHistory(history === a.id ? null : a.id)}
          />
          {history === a.id && <History request={request} id={a.id} />}
        </View>
      ))}
      {!!r.data?.reset_required && (
        <Text>Results changed. Refresh accounts.</Text>
      )}
      <Button
        title="Previous accounts"
        disabled={r.busy || !r.data?.previous_cursor}
        run={() => r.page("before", r.data.previous_cursor)}
      />
      <Button
        title="Next accounts"
        disabled={r.busy || !r.data?.next_cursor}
        run={() => r.page("after", r.data.next_cursor)}
      />
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 16 },
  title: { fontSize: 26, fontWeight: "800", color: "#15211D" },
  heading: { fontSize: 17, fontWeight: "700", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#4B5A51" },
  error: { color: "#A12727" },
  card: {
    gap: 14,
    padding: 18,
    borderWidth: 1,
    borderColor: "#DCE3D9",
    borderRadius: 16,
    backgroundColor: "white",
  },
  input: {
    padding: 14,
    borderWidth: 1,
    borderColor: "#CFD8CF",
    borderRadius: 12,
    fontSize: 16,
    backgroundColor: "white",
    minHeight: 48,
  },
  button: {
    minHeight: 48,
    padding: 14,
    backgroundColor: "#173D2C",
    borderRadius: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  buttonText: { fontSize: 14, fontWeight: "700", color: "white" },
  filters: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  reason: { minHeight: 48, justifyContent: "center" },
});
