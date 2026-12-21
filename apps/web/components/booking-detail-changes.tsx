"use client";
import {
  bookingDetailFields,
  bookingSports,
  changedBookingFields,
  detailText,
} from "@pitchside/contracts/booking-details";
import { useBookingDetails } from "@pitchside/contracts/use-booking-details";
const when = (v: string) =>
  new Date(v).toLocaleString("en-IE", {
    timeZone: "Europe/Dublin",
    dateStyle: "medium",
    timeStyle: "short",
  });
export function BookingDetailChanges({
  booking,
  request,
  reload,
}: {
  booking: any;
  request: (path: string, method?: string, data?: any) => Promise<any>;
  reload: () => void | Promise<void>;
}) {
  const view = booking.detail_changes;
  const v = useBookingDetails({
    id: booking.id,
    view,
    request,
    reload,
    makeId: () => crypto.randomUUID(),
  });
  if (!view) return null;
  return (
    <section className="panel padded">
      <h3>Agree booking details</h3>
      <p>
        Propose a venue, contact or cover-instruction change. Both booking
        parties must agree before it takes effect. Fees stay the same; use
        “Agree a new time” for schedule changes.
      </p>
      <details style={{ marginBottom: 16 }}>
        <summary>Current agreed details</summary>
        <dl>
          {bookingDetailFields.map((f) => (
            <div
              key={f.key}
              style={{ marginTop: 12, overflowWrap: "anywhere" }}
            >
              <dt>
                <strong>{f.label}</strong>
              </dt>
              <dd style={{ margin: 0, whiteSpace: "pre-wrap" }}>
                {detailText(view.current[f.key]) || "Not specified"}
              </dd>
            </div>
          ))}
        </dl>
      </details>
      {v.error && (
        <p role="alert" className="error-box">
          {v.error}
        </p>
      )}
      {v.success && <p role="status">{v.success}</p>}
      {v.pending && !v.busy && (
        <div className="row gap wrap">
          <p>The result is unconfirmed. Retry sends the same request.</p>
          <button className="button" onClick={v.retry}>
            Retry same request
          </button>
        </div>
      )}
      {!v.editing && view.can_propose && !v.pending && (
        <button className="button secondary" onClick={v.edit}>
          Propose a detail change
        </button>
      )}
      <button
        className="button secondary"
        disabled={v.busy}
        onClick={() => void v.refresh()}
      >
        Refresh booking details
      </button>
      {v.editing && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            v.submit();
          }}
        >
          <fieldset
            disabled={v.busy || !!v.pending}
            style={{ border: 0, padding: 0, minWidth: 0 }}
          >
            <legend>Proposed arrangements</legend>
            <div className="form-grid">
              {bookingDetailFields.map((f) => (
                <label className="field" key={f.key}>
                  <span>{f.label}</span>
                  {f.key === "sport" ? (
                    <select
                      value={v.draft[f.key]}
                      onChange={(e) => v.setField(f.key, e.target.value)}
                    >
                      {bookingSports.map((s) => (
                        <option key={s}>{s}</option>
                      ))}
                    </select>
                  ) : ["description", "duties"].includes(f.key) ? (
                    <textarea
                      value={v.draft[f.key]}
                      minLength={f.min}
                      maxLength={f.max}
                      required={f.min > 0}
                      rows={4}
                      onChange={(e) => v.setField(f.key, e.target.value)}
                    />
                  ) : (
                    <input
                      value={v.draft[f.key]}
                      minLength={f.min}
                      maxLength={f.max}
                      required={f.min > 0}
                      onChange={(e) => v.setField(f.key, e.target.value)}
                    />
                  )}
                </label>
              ))}
            </div>
            <p>
              The other party must respond before the displayed deadline. Until
              then, follow the current booking details.
            </p>
            <div className="row gap wrap">
              <button className="button" type="submit">
                {v.busy ? "Sending…" : "Send details proposal"}
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={v.cancel}
              >
                Cancel editing
              </button>
            </div>
          </fieldset>
        </form>
      )}
      {view.history.map((r: any) => (
        <details
          key={r.id}
          open={r.status === "pending"}
          style={{
            marginTop: 20,
            borderTop: "1px solid #dfe5dc",
            paddingTop: 16,
          }}
        >
          <summary>
            <strong>Details proposal · {r.status}</strong>
            <span className="small muted"> · {when(r.created_at)}</span>
          </summary>
          <p>
            {r.proposed_by_you
              ? "Proposed by you."
              : "Proposed by the other booking party."}{" "}
            {r.status === "pending"
              ? `Respond by ${when(r.expires_at)} (Ireland).`
              : "Historical comparison; the booking above shows current arrangements."}
          </p>
          {changedBookingFields(r.original, r.proposed).map((f) => (
            <div
              key={f.key}
              style={{
                padding: "12px 0",
                overflowWrap: "anywhere",
                borderBottom: "1px solid #edf0e9",
              }}
            >
              <strong>{f.label}</strong>
              <p style={{ whiteSpace: "pre-wrap" }}>
                <span className="muted">Before: </span>
                {detailText(r.original[f.key]) || "Not specified"}
              </p>
              <p style={{ whiteSpace: "pre-wrap" }}>
                <strong>Proposed: </strong>
                {detailText(r.proposed[f.key]) || "Not specified"}
              </p>
            </div>
          ))}
          {r.can_respond && (
            <div className="row gap wrap" style={{ marginTop: 16 }}>
              <button
                className="button"
                disabled={v.busy || !!v.pending}
                onClick={() => v.respond(r.id, "accept")}
              >
                Accept proposed details
              </button>
              <button
                className="button secondary"
                disabled={v.busy || !!v.pending}
                onClick={() => v.respond(r.id, "decline")}
              >
                Decline details proposal
              </button>
            </div>
          )}
          {r.can_withdraw && (
            <button
              className="button secondary"
              disabled={v.busy || !!v.pending}
              onClick={() => v.respond(r.id, "withdraw")}
            >
              Withdraw details proposal
            </button>
          )}
        </details>
      ))}
    </section>
  );
}
