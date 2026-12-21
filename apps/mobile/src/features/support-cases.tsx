import { useStaffGuestReplies } from "@pitchside/contracts/use-guest-support";
import { useRef, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet } from "react-native";
import { router } from "expo-router";
import * as Crypto from "expo-crypto";
import { useSupportCases } from "@pitchside/contracts/use-support-cases";
import {
  supportStatuses,
  supportCaseFilters,
  supportStatusText,
  supportDateTime,
  supportResponseText,
} from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;

function Action({
  title,
  onPress,
  disabled = false,
  secondary = false,
}: {
  title: string;
  onPress: () => void;
  disabled?: boolean;
  secondary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        s.button,
        secondary && s.secondary,
        disabled && { opacity: 0.45 },
      ]}
    >
      <Text style={[s.buttonText, secondary && s.secondaryText]}>{title}</Text>
    </Pressable>
  );
}
export function SupportCaseScreen({
  request,
  id,
  manager,
}: {
  request: Request;
  id: string;
  manager: boolean;
}) {
  const state = useSupportCases(request, id, manager);
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState("all"),
    [assigneeQuery, setAssigneeQuery] = useState(""),
    [assigned, setAssigned] = useState(""),
    [status, setStatus] = useState("in_progress"),
    [reason, setReason] = useState(""),
    [body, setBody] = useState(""),
    [sending, setSending] = useState(false),
    [sendError, setSendError] = useState("");
  const attempt = useRef({ body: "", id: "" }),
    c = state.data;
  async function create() {
    if (sending) return;
    setSending(true);
    setSendError("");
    const text = body.trim();
    if (attempt.current.body !== text)
      attempt.current = { body: text, id: Crypto.randomUUID() };
    try {
      const r = await request("/v1/support", "POST", {
        body: text,
        request_id: attempt.current.id,
      });
      router.push(`/support-cases?id=${r.case_id}`);
    } catch (e: any) {
      setSendError(e.message);
    } finally {
      setSending(false);
    }
  }
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.title}>
        {id ? "Support case" : "Support cases"}
      </Text>
      <Text style={s.body}>
        Track enquiries here. Booking disputes, cancellations and refunds have a
        separate review.
      </Text>
      <View style={s.toolbar}>
        {!!id && (
          <Action
            title="All support cases"
            secondary
            onPress={() => router.replace("/support-cases")}
          />
        )}
        <Action
          title="Refresh"
          secondary
          onPress={state.refresh}
          disabled={state.busy}
        />
      </View>
      {!!(state.error || sendError) && (
        <Text accessibilityRole="alert" style={s.error}>
          {state.error || sendError}
        </Text>
      )}
      {!id && (
        <View style={s.card}>
          <Text style={s.label}>Search case reference</Text>
          <TextInput
            accessibilityLabel="Search case reference"
            value={query}
            maxLength={160}
            onChangeText={setQuery}
            style={s.input}
            onSubmitEditing={() => state.search(query, filter)}
          />
          <Text style={s.label}>Case status</Text>
          <View style={s.choices}>
            {supportCaseFilters.map(([value, label]) => (
              <Pressable
                key={value}
                accessibilityRole="radio"
                accessibilityLabel={label}
                accessibilityState={{ selected: filter === value }}
                style={[s.choice, filter === value && s.selected]}
                onPress={() => {
                  setFilter(value);
                  state.search(query, value);
                }}
              >
                <Text style={s.body}>{label}</Text>
              </Pressable>
            ))}
          </View>
          <Action
            title="Search cases"
            onPress={() => state.search(query, filter)}
          />
          <Action
            title="Clear filters"
            secondary
            onPress={() => {
              setQuery("");
              setFilter("all");
              state.search("", "all");
            }}
          />
        </View>
      )}
      {!c && !state.error && <Text style={s.body}>Loading support cases…</Text>}
      {c && !!id && (
        <View style={s.card}>
          <Text style={s.status}>{supportStatusText(c.status, manager)}</Text>
          <Text style={s.body}>{supportResponseText(c)}</Text>
          <Text selectable style={s.body}>
            Reference: {c.id}
          </Text>
          {c.contact && (
            <>
              <Text style={s.label}>{c.contact.name}</Text>
              <Text selectable style={s.body}>
                {c.contact.email} ·{" "}
                {c.contact.email_verified_at
                  ? "Mailbox verified"
                  : "Unverified address"}
              </Text>
              <Text selectable style={s.body}>
                {c.contact.message}
              </Text>
              <StaffGuestReplies
                key={c.id}
                request={request}
                c={c}
                onSent={state.refresh}
              />
            </>
          )}
          {!!c.conversation_id && c.can_open_conversation && (
            <Action
              title="Open conversation"
              onPress={() => router.push(`/messages/${c.conversation_id}`)}
            />
          )}
          {!!c.conversation_id && !c.can_open_conversation && c.can_manage && (
            <Text style={s.body}>
              Assign this case to yourself to join its conversation.
            </Text>
          )}
          {c.can_manage && (
            <>
              <Text style={s.label}>Case ownership & status</Text>
              <Text style={s.body}>
                Assignment records responsibility. Current support staff can
                review this case. Internal reasons stay private.
              </Text>
              <Text style={s.body}>
                Owner:{" "}
                {c.assignee?.full_name ||
                  (c.assigned_to ? "Former support team member" : "Unassigned")}
                {c.assignee &&
                  !c.assignee.available &&
                  " · unavailable — reassign"}
              </Text>
              <Text style={s.label}>Search support staff</Text>
              <TextInput
                accessibilityLabel="Search support staff"
                value={assigneeQuery}
                maxLength={160}
                editable={!state.busy}
                onChangeText={setAssigneeQuery}
                style={s.input}
                onSubmitEditing={() => {
                  setAssigned("");
                  state.searchAssignees(assigneeQuery);
                }}
              />
              <Action
                title="Search support staff"
                secondary
                disabled={state.busy}
                onPress={() => {
                  setAssigned("");
                  state.searchAssignees(assigneeQuery);
                }}
              />
              <Action
                title="Clear support team member search"
                secondary
                disabled={state.busy}
                onPress={() => {
                  setAssigned("");
                  setAssigneeQuery("");
                  state.searchAssignees("");
                }}
              />
              {!!state.assigneeError && (
                <Text accessibilityRole="alert" style={s.error}>
                  {state.assigneeError}
                </Text>
              )}
              {!state.assigneePage && !state.assigneeError && (
                <Text style={s.body}>Loading support staff…</Text>
              )}
              {state.assigneePage && (
                <Text style={s.body}>
                  {state.assigneePage.total} available support staff · oldest
                  accounts first
                </Text>
              )}
              <Text style={s.label}>Assign to</Text>
              {state.assignees.map((a: any) => (
                <Pressable
                  key={a.id}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: assigned === a.id }}
                  disabled={state.busy}
                  onPress={() => setAssigned(a.id)}
                  style={[s.choice, assigned === a.id && s.selected]}
                >
                  <Text style={s.body}>{a.full_name}</Text>
                  <Text style={s.reference}>{a.id}</Text>
                </Pressable>
              ))}
              {(["before", "after"] as const).map((direction) => {
                const cursor =
                  direction === "before"
                    ? state.assigneePage?.previous_cursor
                    : state.assigneePage?.next_cursor;
                return (
                  cursor && (
                    <Action
                      key={direction}
                      title={
                        direction === "before"
                          ? "Previous support staff"
                          : "Next support staff"
                      }
                      secondary
                      disabled={state.busy}
                      onPress={() => {
                        setAssigned("");
                        state.pageAssignees(direction, cursor);
                      }}
                    />
                  )
                );
              })}
              <Text style={s.label}>New status</Text>
              <View style={s.choices}>
                {supportStatuses
                  .filter(
                    (value) =>
                      c.source !== "guest" ||
                      !!c.contact?.email_verified_at ||
                      value !== "waiting_on_requester",
                  )
                  .map((value) => (
                    <Pressable
                      key={value}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: status === value }}
                      disabled={state.busy}
                      onPress={() => setStatus(value)}
                      style={[s.choice, status === value && s.selected]}
                    >
                      <Text style={s.body}>
                        {supportStatusText(value, manager)}
                      </Text>
                    </Pressable>
                  ))}
              </View>
              <Text style={s.label}>Internal reason</Text>
              <TextInput
                accessibilityLabel="Internal reason"
                multiline
                value={reason}
                onChangeText={setReason}
                maxLength={2000}
                editable={!state.busy}
                style={s.input}
              />
              <Action
                title="Save assignment"
                disabled={
                  state.busy ||
                  !assigned ||
                  !state.assignees.some((a: any) => a.id === assigned) ||
                  assigned === c.assigned_to ||
                  reason.trim().length < 10 ||
                  c.status === "resolved"
                }
                onPress={() => {
                  void state
                    .change({
                      action: "assign",
                      assigned_to: assigned,
                      reason: reason.trim(),
                    })
                    .then((ok) => {
                      if (ok) setReason("");
                    });
                }}
              />
              <Action
                title="Publish status"
                disabled={
                  state.busy ||
                  status === c.status ||
                  reason.trim().length < 10 ||
                  (c.status === "resolved" && status !== "open")
                }
                onPress={() => {
                  void state
                    .change({ action: "status", status, reason: reason.trim() })
                    .then((ok) => {
                      if (ok) setReason("");
                    });
                }}
              />
              {c.status === "resolved" && (
                <Text style={s.body}>
                  Choose Received to reopen before making other changes.
                </Text>
              )}
            </>
          )}
        </View>
      )}
      {c && !!id && state.history && (
        <View style={s.card}>
          <Text accessibilityRole="header" style={s.label}>
            Case history
          </Text>
          <Text style={s.body}>
            Opened {supportDateTime(c.created_at)}.{" "}
            {c.can_manage
              ? "Internal reasons are visible only to support staff."
              : "Your published status updates, newest first."}
          </Text>
          {!state.history.items.length && (
            <Text style={s.body}>
              No {c.can_manage ? "changes" : "status updates"} yet.
            </Text>
          )}
          {state.history.items.map((entry: any) => (
            <View key={entry.id} style={s.historyEntry}>
              <Text style={s.status}>
                {entry.action === "assign"
                  ? `Assigned to ${entry.assignee_name || "Former support team member"}`
                  : supportStatusText(entry.status, manager)}
              </Text>
              <Text style={s.body}>{supportDateTime(entry.created_at)}</Text>
              {c.can_manage && (
                <>
                  <Text style={s.body}>
                    Changed by{" "}
                    {entry.actor_name ||
                      (entry.guest_message_id
                        ? "Guest requester"
                        : "Former support team member")}
                  </Text>
                  <Text selectable style={s.body}>
                    {entry.reason}
                  </Text>
                </>
              )}
            </View>
          ))}
          <View style={s.toolbar}>
            {state.history.previous_cursor && (
              <Action
                secondary
                title="Newer updates"
                onPress={() =>
                  state.historyPage("before", state.history.previous_cursor)
                }
              />
            )}
            {state.history.next_cursor && (
              <Action
                secondary
                title="Older updates"
                onPress={() =>
                  state.historyPage("after", state.history.next_cursor)
                }
              />
            )}
          </View>
        </View>
      )}
      {c && !id && (
        <>
          <Text style={s.body}>{c.total} cases · newest first</Text>
          {c.items.map((x: any) => (
            <View style={s.card} key={x.id}>
              <Text style={s.label}>
                {x.source === "guest" ? "Guest enquiry" : "Account support"}
              </Text>
              <Text style={s.status}>
                {supportStatusText(x.status, manager)}
              </Text>
              <Text selectable style={s.body}>
                {x.id}
              </Text>
              <Action
                title="View case"
                onPress={() => router.push(`/support-cases?id=${x.id}`)}
              />
            </View>
          ))}
          {!c.items.length && (
            <Text style={s.body}>No support cases match these filters.</Text>
          )}
          {c.previous_cursor && (
            <Action
              title="Previous page"
              onPress={() => state.page("before", c.previous_cursor)}
            />
          )}
          {c.next_cursor && (
            <Action
              title="Next page"
              onPress={() => state.page("after", c.next_cursor)}
            />
          )}
        </>
      )}
      {!id && (
        <View style={s.card}>
          <Text style={s.label}>Start account support</Text>
          <Text style={s.body}>
            Ask about your account or the platform. Leave out patient records.
          </Text>
          <TextInput
            accessibilityLabel="Your enquiry"
            multiline
            value={body}
            onChangeText={setBody}
            maxLength={4000}
            editable={!sending}
            style={s.input}
          />
          <Action
            title={sending ? "Sending…" : "Start support case"}
            disabled={sending || body.trim().length < 10}
            onPress={() => void create()}
          />
        </View>
      )}
    </View>
  );
}
const s = StyleSheet.create({
  stack: { gap: 16 },
  reference: { fontSize: 11, lineHeight: 17, color: "#4B5A51", flexShrink: 1 },
  historyEntry: {
    borderTopWidth: 1,
    borderTopColor: "#DCE3DA",
    paddingTop: 14,
    gap: 6,
  },
  toolbar: {
    flexDirection: "row",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 8,
  },
  secondary: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: "#CFD8CF",
  },
  secondaryText: { color: "#173D2C" },
  title: { fontSize: 30, fontWeight: "800", color: "#15211D" },
  body: { fontSize: 14, lineHeight: 22, color: "#4B5A51" },
  label: { fontSize: 17, fontWeight: "700", color: "#15211D" },
  card: {
    padding: 18,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "#DCE3DA",
    backgroundColor: "white",
    gap: 14,
  },
  status: { fontSize: 16, fontWeight: "700", color: "#195238" },
  button: {
    minHeight: 48,
    padding: 14,
    borderRadius: 12,
    backgroundColor: "#173D2C",
    alignItems: "center",
  },
  buttonText: { fontSize: 14, fontWeight: "700", color: "white" },
  input: {
    minHeight: 100,
    padding: 12,
    borderWidth: 1,
    borderColor: "#C9D4CA",
    borderRadius: 12,
    textAlignVertical: "top",
    backgroundColor: "white",
    fontSize: 15,
  },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: {
    minHeight: 44,
    borderWidth: 1,
    borderColor: "#CFD8CF",
    borderRadius: 12,
    padding: 10,
  },
  selected: { backgroundColor: "#DDF75C" },
  error: { color: "#9D3425", fontSize: 14, lineHeight: 22 },
});

function StaffGuestReplies({
  request,
  c,
  onSent,
}: {
  request: Request;
  c: any;
  onSent: () => void;
}) {
  const r = useStaffGuestReplies(
    request,
    Crypto.randomUUID,
    c.id,
    c.version,
    onSent,
  );
  const canReply = !!c.contact.email_verified_at && c.status !== "resolved";
  return (
    <View style={s.stack}>
      <Text accessibilityRole="header" style={s.label}>
        Guest conversation
      </Text>
      <Text style={s.body}>
        Newest replies first. Replying marks the case as waiting for the guest.
      </Text>
      {!!r.error && (
        <Text accessibilityRole="alert" style={s.body}>
          {r.error}
        </Text>
      )}
      <Action
        title="Refresh replies"
        secondary
        disabled={r.busy}
        onPress={r.refresh}
      />
      {!r.data && !r.error && <Text style={s.body}>Loading replies…</Text>}
      {r.data && !r.data.items.length && (
        <Text style={s.body}>No replies yet.</Text>
      )}
      {r.data?.items.map((m: any) => (
        <View key={m.id} style={s.historyEntry}>
          <Text style={s.label}>
            {m.author_kind === "staff"
              ? "Pitchside support"
              : "Guest requester"}
          </Text>
          <Text style={s.body}>{supportDateTime(m.created_at)}</Text>
          <Text selectable style={s.body}>
            {m.body}
          </Text>
        </View>
      ))}
      {!!r.data?.reset_required && (
        <Text style={s.body}>
          Replies changed. Refresh the case to return to the latest replies.
        </Text>
      )}
      {!!r.data?.previous_cursor && (
        <Action
          title="Newer replies"
          secondary
          disabled={r.busy}
          onPress={() => r.page("before", r.data.previous_cursor)}
        />
      )}
      {!!r.data?.next_cursor && (
        <Action
          title="Older replies"
          secondary
          disabled={r.busy}
          onPress={() => r.page("after", r.data.next_cursor)}
        />
      )}
      {!canReply ? (
        <Text style={s.body}>
          {c.status === "resolved"
            ? "Reopen this case to send a reply."
            : "The guest must verify their mailbox before you can send a secure reply."}
        </Text>
      ) : (
        <>
          <Text style={s.label}>Reply to guest</Text>
          <TextInput
            accessibilityLabel="Reply to guest"
            multiline
            maxLength={4000}
            value={r.body}
            onChangeText={r.setBody}
            editable={!r.busy}
            style={[s.input, { minHeight: 120, textAlignVertical: "top" }]}
          />
          <Text style={s.body}>
            Email updates contain secure access instructions, never this private
            reply.
          </Text>
          <Action
            title="Send guest reply"
            disabled={r.busy || !r.body.trim()}
            onPress={() => void r.send()}
          />
        </>
      )}
    </View>
  );
}
