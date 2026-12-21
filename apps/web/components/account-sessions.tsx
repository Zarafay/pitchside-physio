"use client";
import {
  useAccountSessions,
  sessionTime,
} from "@pitchside/contracts/use-account-sessions";
type Request = (path: string, method?: string, data?: any) => Promise<any>;
export function AccountSessions({ request }: { request: Request }) {
  const s = useAccountSessions(request);
  return (
    <section
      className="panel padded narrow"
      aria-labelledby="account-sessions-title"
    >
      <h2 id="account-sessions-title">Your sign-ins</h2>
      <p>
        Review active sign-ins across the app and website. Times are shown in
        Ireland time. A browser or app can have more than one sign-in.
      </p>
      {s.error && (
        <p role="alert" className="notice">
          {s.error}
        </p>
      )}
      {s.message && (
        <p role="status" className="notice">
          {s.message}
        </p>
      )}
      <button
        className="button secondary"
        disabled={s.busy}
        onClick={() => void s.refresh()}
      >
        Refresh sign-ins
      </button>
      {!s.data ? (
        <p>Loading sign-ins…</p>
      ) : (
        <>
          {s.data.sessions.map((item) => (
            <div
              key={item.id}
              style={{ padding: "16px 0", borderBottom: "1px solid #e2e7df" }}
            >
              <strong>
                {item.current_session ? "This sign-in" : "Other sign-in"}
              </strong>
              <p>
                Started {sessionTime(item.started_at)}
                <br />
                {item.refreshed_at
                  ? `Last refreshed ${sessionTime(item.refreshed_at)}`
                  : "Not refreshed yet"}
              </p>
              {!item.current_session && (
                <button
                  className="button secondary"
                  disabled={s.busy}
                  onClick={() => s.select(item)}
                  aria-label={`End sign-in started ${sessionTime(item.started_at)}`}
                >
                  End this sign-in
                </button>
              )}
            </div>
          ))}
          {s.data.has_more && (
            <p>
              Showing the latest 100 sign-ins. Refresh after ending these to see
              older entries.
            </p>
          )}
        </>
      )}
      {s.selected && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void s.revoke();
          }}
          style={{ marginTop: 20 }}
        >
          <h3>End this other sign-in?</h3>
          <p>
            Started {sessionTime(s.selected.started_at)}. This ends its access
            to Pitchside. Your current sign-in stays active.
          </p>
          <label className="field">
            Confirm your password
            <input
              aria-label="Password to end sign-in"
              type="password"
              autoComplete="current-password"
              value={s.password}
              onChange={(e) => s.setPassword(e.target.value)}
              maxLength={200}
              required
              disabled={s.busy}
            />
          </label>
          <div className="actions">
            <button className="button" disabled={s.busy || !s.password}>
              {s.busy ? "Working…" : "Confirm and end sign-in"}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={s.busy}
              onClick={() => s.select(null)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      <p className="muted">
        Don’t recognise a sign-in? End it, then reset your password and contact
        support. A refresh time is not a record of every action.
      </p>
    </section>
  );
}
