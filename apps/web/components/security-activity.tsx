"use client";
import {
  useSecurityActivity,
  securityActivityLabels,
} from "@pitchside/contracts/use-security-activity";
import { sessionTime } from "@pitchside/contracts/use-account-sessions";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export function SecurityActivity({ request }: { request: Request }) {
  const s = useSecurityActivity(request);
  return (
    <section
      className="panel padded narrow"
      aria-labelledby="security-activity-title"
    >
      <h2 id="security-activity-title">Account activity alerts</h2>
      <p>
        These alerts follow repeated unsuccessful password checks and then a
        valid password check. Mistyped passwords can cause this; an alert does
        not prove someone accessed your account.
      </p>
      {s.error && (
        <p role="alert" className="notice">
          {s.error}
        </p>
      )}
      <button
        className="button secondary"
        disabled={s.busy}
        onClick={s.refresh}
      >
        Refresh activity
      </button>
      {!s.page && !s.error && <p>Loading account activity…</p>}
      {s.page?.items.length === 0 && (
        <p>No account activity alerts to review.</p>
      )}
      {s.page?.items.map((item) => (
        <article
          key={item.id}
          style={{ padding: "18px 0", borderBottom: "1px solid #e2e7df" }}
        >
          <h3>{securityActivityLabels[item.status]}</h3>
          <p>Alert: {sessionTime(item.created_at)} (Ireland)</p>
          {item.public_note && (
            <>
              <h4>Administrator response</h4>
              <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {item.public_note}
              </p>
              <p>
                Review closure does not certify account security. Contact
                support if you still need help.
              </p>
            </>
          )}
          <div className="actions">
            {item.status === "unreviewed" && (
              <button
                className="button secondary"
                disabled={s.busy}
                onClick={() => s.select(item, "recognise")}
              >
                I recognise this activity
              </button>
            )}
            {["unreviewed", "recognised"].includes(item.status) && (
              <button
                className="button"
                disabled={s.busy}
                onClick={() => s.select(item, "report")}
              >
                I don’t recognise this
              </button>
            )}
          </div>
          {s.selected && s.selected.item.id === item.id && (
            <div
              className="notice"
              role="region"
              aria-label="Confirm activity response"
            >
              <h3>
                {s.selected.action === "report"
                  ? "Report this activity?"
                  : "Mark this activity as recognised?"}
              </h3>
              <p>Alert: {sessionTime(s.selected.item.created_at)} (Ireland)</p>
              <p>
                {s.selected.action === "report"
                  ? "An administrator will review your report. This does not end sign-ins or reset your password. Review your sign-ins below and reset your password if needed."
                  : "This records your response. You can report this alert later if you change your mind."}
              </p>
              <div className="actions">
                <button
                  className="button"
                  disabled={s.busy}
                  onClick={() => void s.confirm()}
                >
                  {s.busy
                    ? "Saving…"
                    : s.selected.action === "report"
                      ? "Send activity report"
                      : "Confirm recognised activity"}
                </button>
                <button
                  className="button secondary"
                  disabled={s.busy}
                  onClick={s.cancel}
                >
                  Cancel response
                </button>
              </div>
            </div>
          )}
        </article>
      ))}
      <div className="actions">
        {s.page?.previous_cursor && (
          <button
            className="button secondary"
            disabled={s.busy}
            onClick={() => s.navigate("before", s.page!.previous_cursor!)}
          >
            Newer alerts
          </button>
        )}
        {s.page?.next_cursor && (
          <button
            className="button secondary"
            disabled={s.busy}
            onClick={() => s.navigate("after", s.page!.next_cursor!)}
          >
            Older alerts
          </button>
        )}
      </div>
    </section>
  );
}
