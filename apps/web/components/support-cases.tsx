"use client";
import { AdminFilterContent } from "./admin-shell";
import { useStaffGuestReplies } from "@pitchside/contracts/use-guest-support";
import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  supportStatuses,
  supportCaseFilters,
  supportStatusText,
  supportDateTime,
  supportResponseText,
} from "@pitchside/contracts/support";
import { useSupportCases } from "@pitchside/contracts/use-support-cases";
type Request = (path: string, method?: string, body?: any) => Promise<any>;

export function SupportCases({
  request,
  manager,
}: {
  request: Request;
  manager: boolean;
}) {
  const id = useSearchParams().get("id") || "";
  return (
    <SupportCasesView key={id} request={request} manager={manager} id={id} />
  );
}
function SupportCasesView({
  request,
  manager,
  id,
}: {
  request: Request;
  manager: boolean;
  id: string;
}) {
  const state = useSupportCases(request, id, manager),
    router = useRouter();
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState("all"),
    [assigneeQuery, setAssigneeQuery] = useState(""),
    [assigned, setAssigned] = useState(""),
    [status, setStatus] = useState("in_progress"),
    [reason, setReason] = useState(""),
    [body, setBody] = useState(""),
    [sending, setSending] = useState(false),
    [sendError, setSendError] = useState("");
  const attempt = useRef({ body: "", id: "" });
  const c = state.data;
  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (sending) return;
    setSending(true);
    setSendError("");
    const text = body.trim();
    if (attempt.current.body !== text)
      attempt.current = { body: text, id: crypto.randomUUID() };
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
    <section>
      <div className="row between wrap">
        <h1>{id ? "Support case" : "Support cases"}</h1>
        <button
          className="button secondary"
          disabled={state.busy}
          onClick={state.refresh}
        >
          Refresh
        </button>
      </div>
      <p>
        Follow enquiries here. Booking cancellations, disputes and refunds keep
        their own review process.
      </p>
      {id && (
        <Link className="button secondary" href="/support-cases">
          All support cases
        </Link>
      )}
      {(state.error || sendError) && (
        <p role="alert">{state.error || sendError}</p>
      )}
      {!id && (
        <AdminFilterContent>
          <form
            className="panel padded stack"
            onSubmit={(e) => {
              e.preventDefault();
              state.search(query, filter);
            }}
          >
            <label className="field">
              Search case reference
              <input
                aria-label="Search case reference"
                value={query}
                maxLength={160}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <label className="field">
              Case status
              <select
                aria-label="Case status"
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  state.search(query, e.target.value);
                }}
              >
                {supportCaseFilters.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <div className="row gap wrap">
              <button className="button">Search cases</button>
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                  state.search("", "all");
                }}
              >
                Clear filters
              </button>
            </div>
          </form>
        </AdminFilterContent>
      )}
      {!c && !state.error && <p>Loading support cases…</p>}
      {c && id && (
        <div className="panel padded" style={{ marginTop: 24 }}>
          <span className="badge">{supportStatusText(c.status, manager)}</span>
          <p className="small">{supportResponseText(c)}</p>
          <p className="small" style={{ overflowWrap: "anywhere" }}>
            Reference: {c.id}
          </p>
          {c.contact && (
            <>
              <h2>{c.contact.name}</h2>
              <p style={{ overflowWrap: "anywhere" }}>
                {c.contact.email} ·{" "}
                {c.contact.email_verified_at
                  ? "Mailbox verified"
                  : "Unverified address"}
              </p>
              <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {c.contact.message}
              </p>
              <StaffGuestReplies
                key={c.id}
                request={request}
                c={c}
                onSent={state.refresh}
              />
            </>
          )}
          {c.conversation_id && c.can_open_conversation && (
            <Link
              className="button"
              href={`/messages?thread=${c.conversation_id}`}
            >
              Open conversation
            </Link>
          )}
          {c.conversation_id && !c.can_open_conversation && c.can_manage && (
            <p>Assign this case to yourself to join its conversation.</p>
          )}
          {c.can_manage && (
            <div className="stack">
              <h2>Case ownership & status</h2>
              <p className="small">
                Assignment records responsibility. Current support staff can
                review the case. Internal reasons are not sent to the requester.
              </p>
              <p>
                Owner:{" "}
                {c.assignee?.full_name ||
                  (c.assigned_to ? "Former support team member" : "Unassigned")}
                {c.assignee &&
                  !c.assignee.available &&
                  " · unavailable — reassign"}
              </p>
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  setAssigned("");
                  state.searchAssignees(assigneeQuery);
                }}
              >
                <label className="field">
                  Search support staff
                  <input
                    aria-label="Search support staff"
                    value={assigneeQuery}
                    maxLength={160}
                    disabled={state.busy}
                    onChange={(e) => setAssigneeQuery(e.target.value)}
                  />
                </label>
                <div className="row gap wrap">
                  <button className="button secondary" disabled={state.busy}>
                    Search support staff
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    disabled={state.busy}
                    onClick={() => {
                      setAssigned("");
                      setAssigneeQuery("");
                      state.searchAssignees("");
                    }}
                  >
                    Clear support team member search
                  </button>
                </div>
              </form>
              {state.assigneeError && <p role="alert">{state.assigneeError}</p>}
              {!state.assigneePage && !state.assigneeError && (
                <p>Loading support staff…</p>
              )}
              {state.assigneePage && (
                <p className="small">
                  {state.assigneePage.total} available support staff · oldest
                  accounts first
                </p>
              )}
              <label className="field">
                Assign to
                <select
                  aria-label="Assign to"
                  value={assigned}
                  disabled={state.busy}
                  onChange={(e) => setAssigned(e.target.value)}
                >
                  <option value="">Choose support team member</option>
                  {state.assignees.map((a: any) => (
                    <option key={a.id} value={a.id}>
                      {a.full_name} · {a.id}
                    </option>
                  ))}
                </select>
              </label>
              <div className="row gap wrap">
                {(["before", "after"] as const).map((direction) => {
                  const cursor =
                    direction === "before"
                      ? state.assigneePage?.previous_cursor
                      : state.assigneePage?.next_cursor;
                  return (
                    cursor && (
                      <button
                        key={direction}
                        className="button secondary"
                        disabled={state.busy}
                        onClick={() => {
                          setAssigned("");
                          state.pageAssignees(direction, cursor);
                        }}
                      >
                        {direction === "before"
                          ? "Previous support staff"
                          : "Next support staff"}
                      </button>
                    )
                  );
                })}
              </div>
              <label className="field">
                New status
                <select
                  aria-label="New status"
                  value={status}
                  disabled={state.busy}
                  onChange={(e) => setStatus(e.target.value)}
                >
                  {supportStatuses
                    .filter(
                      (s) =>
                        c.source !== "guest" ||
                        !!c.contact?.email_verified_at ||
                        s !== "waiting_on_requester",
                    )
                    .map((s) => (
                      <option key={s} value={s}>
                        {supportStatusText(s, manager)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                Internal reason
                <textarea
                  rows={3}
                  minLength={10}
                  maxLength={2000}
                  value={reason}
                  disabled={state.busy}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
              <div className="row gap wrap">
                <button
                  className="button"
                  disabled={
                    state.busy ||
                    !assigned ||
                    !state.assignees.some((a: any) => a.id === assigned) ||
                    assigned === c.assigned_to ||
                    reason.trim().length < 10 ||
                    c.status === "resolved"
                  }
                  onClick={async () => {
                    if (
                      await state.change({
                        action: "assign",
                        assigned_to: assigned,
                        reason: reason.trim(),
                      })
                    )
                      setReason("");
                  }}
                >
                  Save assignment
                </button>
                <button
                  className="button secondary"
                  disabled={
                    state.busy ||
                    status === c.status ||
                    reason.trim().length < 10 ||
                    (c.status === "resolved" && status !== "open")
                  }
                  onClick={async () => {
                    if (
                      await state.change({
                        action: "status",
                        status,
                        reason: reason.trim(),
                      })
                    )
                      setReason("");
                  }}
                >
                  Publish status
                </button>
              </div>
              {c.status === "resolved" && (
                <p className="small">
                  Choose Received to reopen before making other changes.
                </p>
              )}
            </div>
          )}
        </div>
      )}
      {c && id && state.history && (
        <section
          className="panel padded"
          style={{ marginTop: 24 }}
          aria-label="Case history"
        >
          <h2>Case history</h2>
          <p className="small">
            Opened {supportDateTime(c.created_at)}.{" "}
            {c.can_manage
              ? "Internal reasons are visible only to support staff."
              : "Your published status updates, newest first."}
          </p>
          {!state.history.items.length && (
            <p>No {c.can_manage ? "changes" : "status updates"} yet.</p>
          )}
          {state.history.items.map((entry: any) => (
            <article
              key={entry.id}
              style={{
                borderTop: "1px solid var(--line, #dce3da)",
                padding: "16px 0",
              }}
            >
              <strong>
                {entry.action === "assign"
                  ? `Assigned to ${entry.assignee_name || "Former support team member"}`
                  : supportStatusText(entry.status, manager)}
              </strong>
              <p className="small">{supportDateTime(entry.created_at)}</p>
              {c.can_manage && (
                <>
                  <p className="small">
                    Changed by{" "}
                    {entry.actor_name ||
                      (entry.guest_message_id
                        ? "Guest requester"
                        : "Former support team member")}
                  </p>
                  <p
                    style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                  >
                    {entry.reason}
                  </p>
                </>
              )}
            </article>
          ))}
          <div className="row wrap">
            {state.history.previous_cursor && (
              <button
                className="button secondary"
                onClick={() =>
                  state.historyPage("before", state.history.previous_cursor)
                }
              >
                Newer updates
              </button>
            )}
            {state.history.next_cursor && (
              <button
                className="button secondary"
                onClick={() =>
                  state.historyPage("after", state.history.next_cursor)
                }
              >
                Older updates
              </button>
            )}
          </div>
        </section>
      )}
      {c && !id && (
        <>
          <p>{c.total} cases · newest first</p>
          {c.items.map((x: any) => (
            <div
              key={x.id}
              className="panel padded"
              style={{ marginBottom: 12 }}
            >
              <h3>
                {x.source === "guest" ? "Guest enquiry" : "Account support"}
              </h3>
              <p>{supportStatusText(x.status, manager)}</p>
              <p className="small" style={{ overflowWrap: "anywhere" }}>
                {x.id}
              </p>
              <Link
                className="button secondary"
                href={`/support-cases?id=${x.id}`}
              >
                View case
              </Link>
            </div>
          ))}
          {!c.items.length && <p>No support cases match these filters.</p>}
          <div className="row gap">
            {c.previous_cursor && (
              <button
                className="button secondary"
                onClick={() => state.page("before", c.previous_cursor)}
              >
                Previous page
              </button>
            )}
            {c.next_cursor && (
              <button
                className="button secondary"
                onClick={() => state.page("after", c.next_cursor)}
              >
                Next page
              </button>
            )}
          </div>
        </>
      )}
      {!id && (
        <form className="panel padded stack" onSubmit={create}>
          <h2>Start account support</h2>
          <p>
            Use this private conversation for account or platform questions.
            Leave out patient records.
          </p>
          <label className="field">
            Your enquiry
            <textarea
              rows={4}
              required
              minLength={10}
              maxLength={4000}
              value={body}
              disabled={sending}
              onChange={(e) => setBody(e.target.value)}
            />
          </label>
          <button className="button" disabled={sending}>
            {sending ? "Sending…" : "Start support case"}
          </button>
        </form>
      )}
    </section>
  );
}

function StaffGuestReplies({
  request,
  c,
  onSent,
}: {
  request: Request;
  c: any;
  onSent: () => void;
}) {
  const s = useStaffGuestReplies(
    request,
    () => crypto.randomUUID(),
    c.id,
    c.version,
    onSent,
  );
  const canReply = !!c.contact.email_verified_at && c.status !== "resolved";
  return (
    <section className="enquiry-stack" aria-label="Guest conversation">
      <h3>Guest conversation</h3>
      <p className="small">
        Newest replies first. Replying marks the case as waiting for the guest.
      </p>
      {s.error && <p role="alert">{s.error}</p>}
      <button
        className="button secondary"
        disabled={s.busy}
        onClick={s.refresh}
      >
        Refresh replies
      </button>
      {!s.data && !s.error && <p>Loading replies…</p>}
      {s.data && !s.data.items.length && <p>No replies yet.</p>}
      {s.data?.items.map((m: any) => (
        <article key={m.id} className="panel padded">
          <strong>
            {m.author_kind === "staff"
              ? "Pitchside support"
              : "Guest requester"}
          </strong>
          <p className="small">{supportDateTime(m.created_at)}</p>
          <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {m.body}
          </p>
        </article>
      ))}
      {s.data?.reset_required && (
        <p>
          Replies changed. Refresh the case to return to the latest replies.
        </p>
      )}
      <div className="row gap wrap">
        {s.data?.previous_cursor && (
          <button
            className="button secondary"
            disabled={s.busy}
            onClick={() => s.page("before", s.data.previous_cursor)}
          >
            Newer replies
          </button>
        )}
        {s.data?.next_cursor && (
          <button
            className="button secondary"
            disabled={s.busy}
            onClick={() => s.page("after", s.data.next_cursor)}
          >
            Older replies
          </button>
        )}
      </div>
      {!canReply ? (
        <p>
          {c.status === "resolved"
            ? "Reopen this case to send a reply."
            : "The guest must verify their mailbox before you can send a secure reply."}
        </p>
      ) : (
        <form
          className="enquiry-stack"
          onSubmit={(e) => {
            e.preventDefault();
            void s.send();
          }}
        >
          <label className="field">
            Reply to guest
            <textarea
              aria-label="Reply to guest"
              rows={4}
              maxLength={4000}
              required
              value={s.body}
              onChange={(e) => s.setBody(e.target.value)}
              disabled={s.busy}
            />
          </label>
          <p className="small">
            The message stays in this enquiry. Email updates contain a secure
            access instruction, never the private reply.
          </p>
          <button className="button" disabled={s.busy || !s.body.trim()}>
            Send guest reply
          </button>
        </form>
      )}
    </section>
  );
}
