"use client";
import { useGuestSupport } from "@pitchside/contracts/use-guest-support";
import {
  supportStatusText,
  supportDateTime,
} from "@pitchside/contracts/support";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function GuestSupportAccess({
  request,
  reference = "",
  email = "",
}: {
  request: Request;
  reference?: string;
  email?: string;
}) {
  const s = useGuestSupport(
    request,
    () => crypto.randomUUID(),
    reference,
    email,
  );
  return (
    <section className="enquiry-stack" aria-label="Track guest enquiry">
      <h3>Track your enquiry</h3>
      <p>
        Use your reference and the email address you submitted. Verify your
        mailbox to view this enquiry without creating an account.
      </p>
      {s.error && <p role="alert">{s.error}</p>}
      {s.notice && <p role="status">{s.notice}</p>}
      {s.expires ? (
        <>
          <p className="small">
            Private access ends {supportDateTime(s.expires)}. Leaving this page
            forgets your access key.
          </p>
          {s.data && (
            <article className="panel padded enquiry-stack">
              <span className="badge">{supportStatusText(s.data.status)}</span>
              <p className="small" style={{ overflowWrap: "anywhere" }}>
                Reference: {s.data.id}
              </p>
              <h4>Your original enquiry</h4>
              <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {s.data.message}
              </p>
              <p className="small">
                Submitted {supportDateTime(s.data.created_at)}
              </p>
              <h4>Replies · newest first</h4>
              {!s.data.messages?.items.length && (
                <p>No replies yet. Add a message below.</p>
              )}
              {s.data.messages?.items.map((m: any) => (
                <article key={m.id} className="panel padded enquiry-stack">
                  <strong>
                    {m.author_kind === "staff" ? "Pitchside support" : "You"}
                  </strong>
                  <span className="small">{supportDateTime(m.created_at)}</span>
                  <p
                    style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                  >
                    {m.body}
                  </p>
                </article>
              ))}
              <div className="row gap wrap">
                {s.data.messages?.previous_cursor && (
                  <button
                    className="button secondary"
                    disabled={s.busy}
                    onClick={() =>
                      void s.refresh({
                        before: s.data.messages.previous_cursor,
                      })
                    }
                  >
                    Newer replies
                  </button>
                )}
                {s.data.messages?.next_cursor && (
                  <button
                    className="button secondary"
                    disabled={s.busy}
                    onClick={() =>
                      void s.refresh({ after: s.data.messages.next_cursor })
                    }
                  >
                    Older replies
                  </button>
                )}
              </div>
              {s.data.messages?.reset_required && (
                <p>
                  Replies changed. Refresh the enquiry to return to the latest
                  messages.
                </p>
              )}
              <form
                className="enquiry-stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void s.sendReply();
                }}
              >
                <label className="field">
                  Your reply
                  <textarea
                    aria-label="Your reply"
                    rows={4}
                    maxLength={4000}
                    required
                    value={s.reply}
                    disabled={s.busy}
                    onChange={(e) => s.setReply(e.target.value)}
                  />
                </label>
                <p className="small">
                  Replies stay in this secure enquiry. Sending a reply reopens a
                  resolved enquiry.
                </p>
                <button className="button" disabled={s.busy || !s.reply.trim()}>
                  Send reply
                </button>
              </form>
              {s.data.email_updates && (
                <label className="row gap enquiry-consent">
                  <input
                    type="checkbox"
                    checked={s.data.email_updates.enabled}
                    disabled={s.busy}
                    onChange={(e) => void s.setEmailUpdates(e.target.checked)}
                  />
                  Email me when support replies or this enquiry changes status.
                </label>
              )}
            </article>
          )}
          <div className="row gap wrap">
            <button
              className="button secondary"
              disabled={s.busy}
              onClick={() => void s.refresh()}
            >
              Refresh enquiry
            </button>
            <button
              className="button"
              disabled={s.busy}
              onClick={() => void s.close()}
            >
              End guest access
            </button>
          </div>
        </>
      ) : (
        <>
          <form
            className="enquiry-stack"
            onSubmit={(e) => {
              e.preventDefault();
              void s.requestCode();
            }}
          >
            <label className="field">
              Enquiry reference
              <input
                aria-label="Enquiry reference"
                value={s.reference}
                onChange={(e) => s.setReference(e.target.value)}
                required
                maxLength={36}
                disabled={s.busy || !!s.challenge}
              />
            </label>
            <label className="field">
              Enquiry email address
              <input
                aria-label="Enquiry email address"
                type="email"
                autoComplete="email"
                value={s.email}
                onChange={(e) => s.setEmail(e.target.value)}
                required
                maxLength={254}
                disabled={s.busy || !!s.challenge}
              />
            </label>
            {!s.challenge && (
              <>
                <label className="row gap enquiry-consent">
                  <input
                    type="checkbox"
                    checked={s.consent}
                    onChange={(e) => s.setConsent(e.target.checked)}
                    required
                    disabled={s.busy}
                  />
                  Send me a verification code for this enquiry. After
                  verification, email me reply and status updates; I can turn
                  these off in the enquiry.
                </label>
                <button className="button" disabled={s.busy || !s.consent}>
                  {s.busy ? "Requesting…" : "Send verification code"}
                </button>
              </>
            )}
          </form>
          {s.challenge && (
            <form
              className="enquiry-stack"
              onSubmit={(e) => {
                e.preventDefault();
                void s.verify();
              }}
            >
              <p>
                If these details match an enquiry, a code will arrive in that
                mailbox. Use the latest code within 10 minutes. Check the
                details if no email arrives.
              </p>
              <label className="field">
                Verification code
                <input
                  aria-label="Guest verification code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{8}"
                  maxLength={8}
                  required
                  value={s.code}
                  onChange={(e) => s.setCode(e.target.value)}
                  disabled={s.busy}
                />
              </label>
              <button className="button" disabled={s.busy}>
                Verify & view enquiry
              </button>
              <div className="row gap wrap">
                <button
                  className="button secondary"
                  type="button"
                  disabled={s.busy}
                  onClick={() => void s.requestCode(true)}
                >
                  Send a new code
                </button>
                <button
                  className="button secondary"
                  type="button"
                  disabled={s.busy}
                  onClick={() => void s.close()}
                >
                  Change enquiry details
                </button>
              </div>
            </form>
          )}
        </>
      )}
    </section>
  );
}
