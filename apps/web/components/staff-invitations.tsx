"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { MailPlus, History, X } from "lucide-react";
import {
  useStaffInvitations,
  useStaffInvitationResource,
  invitationStates,
  invitationTime,
  type InvitationRequest,
} from "@pitchside/contracts/use-staff-invitations";
import { staffPermissions } from "@pitchside/contracts/use-staff-access";
export function StaffInvitations({
  request,
  administrator = false,
  onAccepted,
}: {
  request: InvitationRequest;
  administrator?: boolean;
  onAccepted?: () => Promise<void>;
}) {
  const v = useStaffInvitations(request, administrator),
    [compose, setCompose] = useState(false),
    [email, setEmail] = useState(""),
    [permissions, setPermissions] = useState<string[]>([]),
    [reason, setReason] = useState(""),
    [selected, setSelected] = useState<any>(null),
    [historyPage, setHistoryPage] = useState(1),
    [decision, setDecision] = useState<{ item: any; action: string } | null>(
      null,
    ),
    [decisionReason, setDecisionReason] = useState("");
  const decisionPanel = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (decision) {
      decisionPanel.current?.scrollIntoView({
        block: "center",
        behavior: "smooth",
      });
      decisionPanel.current?.focus({ preventScroll: true });
    }
  }, [decision]);
  const retry = useRef<{ key: string; id: string } | null>(null);
  const history = useStaffInvitationResource(
    request,
    administrator && selected
      ? `${v.base}/${selected.id}/history?page=${historyPage}`
      : null,
    v.version,
  );
  async function create() {
    const body = {
        email: email.trim().toLowerCase(),
        permissions: [...permissions].sort(),
        reason: reason.trim(),
      },
      key = JSON.stringify(body);
    if (retry.current?.key !== key)
      retry.current = { key, id: crypto.randomUUID() };
    if (
      await v.mutate(
        v.base,
        { ...body, request_id: retry.current.id },
        "Invitation created. Email delivery is queued; access starts after acceptance.",
      )
    ) {
      setCompose(false);
      setEmail("");
      setPermissions([]);
      setReason("");
      retry.current = null;
    }
  }
  async function respond() {
    if (!decision) return;
    const { item, action } = decision;
    if (
      await v.mutate(
        `${v.base}/${item.id}/${action}`,
        {
          revision: item.revision,
          ...(administrator ? { reason: decisionReason.trim() } : {}),
        },
        action === "accepted"
          ? "Invitation accepted. Complete authenticator verification to use your staff workspace."
          : `Invitation ${action}.`,
      )
    ) {
      setDecision(null);
      setDecisionReason("");
      if (action === "accepted") {
        try {
          await onAccepted?.();
        } catch {
          /* Account security remains available for refresh. */
        }
      }
    }
  }
  const pageControls = (data: any, page: number, change: (p: number) => void) =>
    data && (
      <div className="actions">
        <span className="muted">
          Page {data.page} of{" "}
          {Math.max(1, Math.ceil(data.total / data.page_size))} · {data.total}{" "}
          records
        </span>
        <button
          className="button secondary"
          disabled={v.busy || data.page <= 1}
          onClick={() => change(data.page - 1)}
        >
          Previous
        </button>
        <button
          className="button secondary"
          disabled={v.busy || data.page * data.page_size >= data.total}
          onClick={() => change(data.page + 1)}
        >
          Next
        </button>
      </div>
    );
  return (
    <div className="stack staff-invitations">
      <div className="staff-invite-toolbar">
        <div>
          <h2>
            {administrator ? "Team onboarding" : "Your staff invitations"}
          </h2>
          <p>
            {administrator
              ? "Invite people to a department, track their response and manage pending access."
              : "Review the department permissions before accepting. Staff work requires authenticator verification."}
          </p>
        </div>
        {administrator && (
          <button
            className="button"
            disabled={v.busy}
            onClick={() => setCompose(!compose)}
          >
            <MailPlus size={18} />
            {compose ? "Close form" : "Invite staff"}
          </button>
        )}
      </div>
      {v.error && (
        <p role="alert" className="error-box">
          {v.error}
        </p>
      )}
      {v.notice && <p role="status">{v.notice}</p>}
      {compose && administrator && (
        <form
          className="panel padded stack"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <h3>Invite a team member</h3>
          <label>
            Email address
            <input
              type="email"
              autoComplete="off"
              required
              maxLength={254}
              value={email}
              disabled={v.busy}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <fieldset className="staff-invite-permissions" disabled={v.busy}>
            <legend>Department permissions</legend>
            {staffPermissions.map((p) => (
              <label key={p.key}>
                <input
                  type="checkbox"
                  checked={permissions.includes(p.key)}
                  onChange={(e) =>
                    setPermissions(
                      e.target.checked
                        ? [...permissions, p.key]
                        : permissions.filter((x) => x !== p.key),
                    )
                  }
                />
                <span>
                  <strong>{p.title}</strong>
                  <small>{p.description}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <label>
            Reason for access
            <textarea
              required
              minLength={10}
              maxLength={2000}
              value={reason}
              disabled={v.busy}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <p className="muted">
            Invitations expire after 7 days. They grant selected departments
            only, after the recipient verifies this email and accepts.
          </p>
          <button
            className="button"
            disabled={
              v.busy || !permissions.length || reason.trim().length < 10
            }
          >
            Send invitation
          </button>
        </form>
      )}
      <div className="staff-invite-toolbar">
        {administrator ? (
          <label>
            Status
            <select
              value={v.state}
              disabled={v.busy}
              onChange={(e) => {
                v.setState(e.target.value);
                setSelected(null);
              }}
            >
              {invitationStates.map((s) => (
                <option key={s} value={s}>
                  {s[0].toUpperCase() + s.slice(1)}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <Link href="/settings" className="button secondary">
            Account security
          </Link>
        )}
        <button
          className="button secondary"
          disabled={v.busy}
          onClick={v.reload}
        >
          Refresh invitations
        </button>
      </div>
      {!v.data && !v.error && <p role="status">Loading invitations…</p>}
      {v.data?.items.length === 0 && (
        <div className="panel padded">
          <h3>
            No {administrator && v.state !== "all" ? v.state + " " : ""}
            invitations
          </h3>
          <p>
            {administrator
              ? "Invite someone when you are ready to add a department member."
              : "Invitations sent to your verified account email will appear here."}
          </p>
        </div>
      )}
      {!!v.data?.items.length && (
        <div className="panel staff-invite-list">
          {v.data.items.map((item: any) => {
            const state = item.effective_status || item.status;
            return (
              <article className="staff-invite-row" key={item.id}>
                <div className="grow">
                  <strong>
                    {administrator
                      ? item.email
                      : `Invited by ${item.inviter_name}`}
                  </strong>
                  <p>
                    {item.permissions
                      .map(
                        (p: string) =>
                          staffPermissions.find((x) => x.key === p)?.title || p,
                      )
                      .join(" · ")}
                  </p>
                  <small className="muted">
                    Expires {invitationTime(item.expires_at)} · Ireland
                  </small>
                </div>
                <span
                  className={`badge ${state === "accepted" ? "green" : "neutral"}`}
                >
                  {state}
                </span>
                <div className="actions">
                  {administrator ? (
                    <>
                      <button
                        className="button secondary"
                        disabled={v.busy}
                        onClick={() => {
                          setSelected(item);
                          setHistoryPage(1);
                        }}
                      >
                        <History size={16} />
                        History
                      </button>
                      {["pending", "expired"].includes(state) && (
                        <button
                          className="button secondary"
                          disabled={v.busy}
                          onClick={() => {
                            setDecision({ item, action: "resent" });
                            setDecisionReason("");
                          }}
                        >
                          Resend
                        </button>
                      )}
                      {item.status === "pending" && (
                        <button
                          className="button secondary"
                          disabled={v.busy}
                          onClick={() => {
                            setDecision({ item, action: "revoked" });
                            setDecisionReason("");
                          }}
                        >
                          Revoke
                        </button>
                      )}
                    </>
                  ) : state === "pending" ? (
                    <>
                      <button
                        className="button"
                        disabled={v.busy}
                        onClick={() =>
                          setDecision({ item, action: "accepted" })
                        }
                      >
                        Review & accept
                      </button>
                      <button
                        className="button secondary"
                        disabled={v.busy}
                        onClick={() =>
                          setDecision({ item, action: "declined" })
                        }
                      >
                        Decline
                      </button>
                    </>
                  ) : state === "accepted" ? (
                    <Link href="/settings" className="button secondary">
                      Open account security
                    </Link>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
      {pageControls(v.data, v.page, v.setPage)}
      {decision && (
        <section
          className="panel padded stack"
          aria-label="Confirm invitation action"
          ref={decisionPanel}
          tabIndex={-1}
        >
          <h3>
            {
              (
                {
                  accepted: "Accept staff access",
                  declined: "Decline invitation",
                  resent: "Resend invitation",
                  revoked: "Revoke invitation",
                } as Record<string, string>
              )[decision.action]
            }
          </h3>
          <p>
            {administrator ? decision.item.email : decision.item.inviter_name} ·{" "}
            {decision.item.permissions.join(" · ")}
          </p>
          {administrator ? (
            <label>
              Reason
              <textarea
                value={decisionReason}
                maxLength={2000}
                disabled={v.busy}
                onChange={(e) => setDecisionReason(e.target.value)}
              />
            </label>
          ) : (
            <p>
              {decision.action === "accepted"
                ? "Accept these department permissions for your account. You will need an authenticator before opening staff tools."
                : "This invitation will close without granting access."}
            </p>
          )}
          <div className="actions">
            <button
              className="button"
              disabled={
                v.busy || (administrator && decisionReason.trim().length < 10)
              }
              onClick={() => void respond()}
            >
              Confirm{" "}
              {decision.action === "resent"
                ? "resend"
                : decision.action === "revoked"
                  ? "revoke"
                  : decision.action === "accepted"
                    ? "acceptance"
                    : "decline"}
            </button>
            <button
              className="button secondary"
              disabled={v.busy}
              onClick={() => setDecision(null)}
            >
              Cancel
            </button>
          </div>
        </section>
      )}
      {selected && administrator && (
        <section className="panel padded stack" aria-label="Invitation history">
          <div className="staff-invite-toolbar">
            <h3>History · {selected.email}</h3>
            <button
              className="button secondary"
              onClick={() => setSelected(null)}
              aria-label="Close invitation history"
            >
              <X size={16} />
            </button>
          </div>
          {history.error && <p role="alert">{history.error}</p>}
          {!history.data && !history.error && <p>Loading history…</p>}
          {history.data?.items.map((h: any) => (
            <div className="staff-invite-history" key={h.id}>
              <strong>
                {h.action} · Revision {h.revision}
              </strong>
              <small>
                {h.actor_name || "System"} · {invitationTime(h.created_at)}{" "}
                Ireland
              </small>
              {h.reason && <p>{h.reason}</p>}
            </div>
          ))}
          {pageControls(history.data, historyPage, setHistoryPage)}
        </section>
      )}
    </div>
  );
}
