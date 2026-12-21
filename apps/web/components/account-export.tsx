"use client";
import { useEffect, useRef, useState } from "react";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function AccountExport({ request }: { request: Request }) {
  const [password, setPassword] = useState(""),
    [archive, setArchive] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const key = useRef<string | null>(null);
  useEffect(() => {
    let live = true;
    void request("/v1/me/exports")
      .then((x) => {
        if (live) setArchive(x[0] ?? null);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [request]);
  async function act(download: boolean) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (download) {
        const data = await request(
          `/v1/me/exports/${archive.id}/download`,
          "POST",
          { password },
        );
        const url = URL.createObjectURL(
          new Blob([JSON.stringify(data, null, 2)], {
            type: "application/json",
          }),
        );
        const a = document.createElement("a");
        a.href = url;
        a.download = "pitchside-account-export.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setMessage(
          "Download started. Keep this personal file somewhere private.",
        );
      } else {
        key.current ??= crypto.randomUUID();
        const ready = await request("/v1/me/exports", "POST", {
          password,
          request_key: key.current,
        });
        setArchive(ready);
        key.current = null;
        setMessage("Export prepared. Confirm your password to download.");
      }
    } catch (e: any) {
      setError(e.message);
      if (e.status === 410) {
        key.current = null;
        setArchive(null);
      }
    } finally {
      setPassword("");
      setBusy(false);
    }
  }
  return (
    <section className="panel padded narrow" aria-label="Account data export">
      <h2>Your account data</h2>
      <p>
        Download a JSON copy of your profile, activity and contributions. Other
        people’s private details and internal notes are excluded. Clean
        credential documents are available separately in your profile.
      </p>
      <p>
        Archives expire after 30 minutes. Preparing another replaces the
        previous archive. For a broader privacy request, contact
        Pitchside through the support form.
      </p>
      {error && (
        <p role="alert" className="error-box">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {archive && (
        <p>
          Export available until{" "}
          {new Date(archive.expires_at).toLocaleString("en-IE", {
            timeZone: "Europe/Dublin",
          })}{" "}
          (Ireland).
        </p>
      )}
      <label className="field">
        Confirm password for account export
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
        />
      </label>
      <div className="row gap">
        <button
          className="button secondary"
          disabled={busy || !password}
          onClick={() => void act(false)}
        >
          Prepare account export
        </button>
        {archive && (
          <button
            className="button"
            disabled={busy || !password}
            onClick={() => void act(true)}
          >
            Download account export
          </button>
        )}
      </div>
    </section>
  );
}
