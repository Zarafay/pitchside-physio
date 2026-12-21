"use client";
import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
type Identity = { current_email: string; pending_email: string | null };
export function EmailIdentity({ request }: { request: Request }) {
  const [data, setData] = useState<Identity | null>(null),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [codes, setCodes] = useState({ current: "", new: "" }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const running = useRef(false);
  useEffect(() => {
    let active = true;
    void request("/v1/me/email")
      .then((v) => {
        if (active) {
          setData(v);
          setEmail(v.pending_email || "");
        }
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request]);
  async function act(mailbox?: "current" | "new") {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await request(
        `/v1/me/email/${mailbox ? "verify" : "request"}`,
        "POST",
        mailbox
          ? { mailbox, code: codes[mailbox] }
          : { email: email.trim(), password },
      );
      if (result.complete) {
        window.location.assign("/login");
        return;
      }
      setMessage(result.message);
      setCodes((previous) =>
        mailbox ? { ...previous, [mailbox]: "" } : { current: "", new: "" },
      );
      setData(await request("/v1/me/email"));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setPassword("");
      setCodes((previous) =>
        mailbox ? { ...previous, [mailbox]: "" } : { current: "", new: "" },
      );
      setBusy(false);
      running.current = false;
    }
  }
  return (
    <section
      className="panel padded narrow"
      aria-labelledby="email-identity-title"
    >
      <h2 id="email-identity-title">Email address</h2>
      <p>
        Your current address stays active until both email addresses are
        confirmed. You will then sign in again on your devices.
      </p>
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {!data ? (
        <p>Loading email settings…</p>
      ) : (
        <>
          <p>
            Current email:{" "}
            <strong style={{ overflowWrap: "anywhere" }}>
              {data.current_email}
            </strong>
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void act();
            }}
          >
            <label className="field">
              New email address
              <input
                aria-label="New email address"
                type="email"
                autoComplete="email"
                maxLength={254}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={busy}
                required
              />
            </label>
            <label className="field">
              Current password
              <input
                aria-label="Current password for email change"
                type="password"
                autoComplete="current-password"
                maxLength={200}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
                required
              />
            </label>
            <button
              className="button primary"
              disabled={busy || !email || !password}
            >
              {busy
                ? "Please wait…"
                : data.pending_email
                  ? "Send fresh confirmation codes"
                  : "Send confirmation codes"}
            </button>
          </form>
          {data.pending_email && (
            <div style={{ marginTop: 24 }}>
              <h3>Confirm both addresses</h3>
              <p>
                Pending email:{" "}
                <strong style={{ overflowWrap: "anywhere" }}>
                  {data.pending_email}
                </strong>
              </p>
              <p>
                Enter each latest six-digit code in its matching box. If you
                already confirmed one, continue with the other. Codes expire
                after 30 minutes.
              </p>
              {(["current", "new"] as const).map((mailbox) => (
                <form
                  key={mailbox}
                  onSubmit={(e) => {
                    e.preventDefault();
                    void act(mailbox);
                  }}
                >
                  <label className="field">
                    Code from {mailbox} email
                    <input
                      aria-label={`Code from ${mailbox} email`}
                      value={codes[mailbox]}
                      onChange={(e) =>
                        setCodes({
                          ...codes,
                          [mailbox]: e.target.value
                            .replace(/\D/g, "")
                            .slice(0, 6),
                        })
                      }
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      disabled={busy}
                      required
                    />
                  </label>
                  <button
                    className="button secondary"
                    disabled={busy || codes[mailbox].length !== 6}
                  >
                    Confirm {mailbox} email
                  </button>
                </form>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
