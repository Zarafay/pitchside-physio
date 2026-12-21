"use client";
import { useEffect, useState } from "react";
import {
  marketplaceSettingFields,
  type MarketplaceValues,
} from "@pitchside/contracts/marketplace-settings";
const fields = Object.entries(marketplaceSettingFields);
const format = (key: string, value: number) =>
  marketplaceSettingFields[key as keyof MarketplaceValues].scale === 100
    ? new Intl.NumberFormat("en-IE", {
        style: "currency",
        currency: "EUR",
      }).format(value / 100)
    : String(value);
export function AdminMarketplaceSettings({
  api,
}: {
  api: (path: string, method?: string, body?: any) => Promise<any>;
}) {
  const [data, setData] = useState<any>(null),
    [values, setValues] = useState<any>({}),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [reload, setReload] = useState(0);
  const [reason, setReason] = useState(""),
    [timing, setTiming] = useState("now"),
    [effective, setEffective] = useState("");
  useEffect(() => {
    let live = true;
    api("/v1/admin/marketplace-settings")
      .then((d) => {
        if (live) {
          setData(d);
          setValues(d.draft);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [api, reload]);
  async function save(action: "draft" | "publish") {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api("/v1/admin/marketplace-settings", "POST", {
        revision: data.revision,
        values,
        action,
        reason,
        ...(action === "publish" && timing === "schedule"
          ? { effective_at: new Date(effective).toISOString() }
          : {}),
      });
      setReload((r) => r + 1);
      setReason("");
      setMessage(
        action === "draft"
          ? "Draft saved. Current marketplace settings are unchanged."
          : timing === "schedule"
            ? "Change scheduled. Existing bookings and paid advert periods keep their recorded values."
            : "Settings applied to new reservations and advert orders.",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function cancel() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api("/v1/admin/marketplace-settings/cancel", "POST", {
        revision: data.revision,
        scheduled_revision: data.next.revision,
        reason,
      });
      setReload((r) => r + 1);
      setReason("");
      setMessage("Scheduled change cancelled.");
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="marketplace-settings stack">
      {error && (
        <p role="alert" className="error-box">
          {error}{" "}
          <button
            className="text-link"
            onClick={() => {
              setError("");
              setReload((r) => r + 1);
            }}
          >
            Refresh settings
          </button>
        </p>
      )}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {!data ? (
        <p>Loading marketplace settings…</p>
      ) : (
        <>
          <section className="panel padded">
            <div className="row between wrap">
              <h2>Current marketplace settings</h2>
              <span className="badge">{data.active.version}</span>
            </div>
            <p>
              Provisional EUR pricing. This panel does not approve launch or
              enable live payments.
            </p>
            <dl className="marketplace-values">
              {fields.map(([key, f]) => (
                <div key={key}>
                  <dt>{f.label}</dt>
                  <dd>{format(key, data.active[key])}</dd>
                </div>
              ))}
            </dl>
          </section>
          {data.next && (
            <section className="notice padded">
              <h3>Scheduled change</h3>
              <p>
                Revision {data.next.revision} takes effect{" "}
                {new Date(data.next.effective_at).toLocaleString("en-IE")} (your
                local time). Cancel it before publishing another version.
              </p>
              <dl className="marketplace-values">
                {fields.map(([key, f]) => (
                  <div key={key}>
                    <dt>{f.label}</dt>
                    <dd>{format(key, data.next.values[key])}</dd>
                  </div>
                ))}
              </dl>
              <label>
                Reason for cancellation
                <input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  minLength={10}
                  maxLength={2000}
                />
              </label>
              <button
                className="button secondary"
                disabled={busy || reason.trim().length < 10}
                onClick={() => void cancel()}
              >
                Cancel scheduled change
              </button>
            </section>
          )}
          <form
            className="panel padded marketplace-settings-form"
            onSubmit={(e) => {
              e.preventDefault();
              const action = (
                e.nativeEvent as SubmitEvent
              ).submitter?.getAttribute("value");
              void save(action === "publish" ? "publish" : "draft");
            }}
          >
            <h2>Edit draft</h2>
            <div className="form-grid">
              {fields.map(([key, f]) => (
                <label key={key}>
                  {f.label}
                  <input
                    type="number"
                    required
                    min={f.min / f.scale}
                    max={f.max / f.scale}
                    step={f.step / f.scale}
                    value={values[key] / f.scale}
                    onChange={(e) =>
                      setValues({
                        ...values,
                        [key]:
                          f.scale === 100
                            ? Math.round(Number(e.target.value) * f.scale)
                            : Number(e.target.value),
                      })
                    }
                  />
                  <span className="small muted">{f.description}</span>
                </label>
              ))}
            </div>
            <label>
              Apply changes
              <select
                value={timing}
                onChange={(e) => setTiming(e.target.value)}
              >
                <option value="now">Apply now</option>
                <option value="schedule">Schedule a change</option>
              </select>
            </label>
            {timing === "schedule" && (
              <label>
                Effective date and time (your local time)
                <input
                  type="datetime-local"
                  required
                  value={effective}
                  onChange={(e) => setEffective(e.target.value)}
                />
                <span className="small muted">
                  Between one minute and 90 days from now.
                </span>
              </label>
            )}
            <label>
              Reason for change
              <textarea
                required
                minLength={10}
                maxLength={2000}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <div className="row wrap gap">
              <button
                className="button secondary"
                type="submit"
                value="draft"
                disabled={busy}
              >
                Save draft
              </button>
              <button
                className="button"
                type="submit"
                value="publish"
                disabled={busy || Boolean(data.next)}
              >
                {timing === "schedule"
                  ? "Schedule settings"
                  : "Apply settings now"}
              </button>
            </div>
          </form>
          <section className="panel padded">
            <h2>Version history</h2>
            <p className="small muted">
              Latest 30 published versions. Loading an old version only updates
              the editor until you save it.
            </p>
            {data.history.map((v: any) => (
              <article className="marketplace-history-item" key={v.revision}>
                <div className="row between wrap gap">
                  <h3>Revision {v.revision}</h3>
                  <span className="badge">
                    {v.cancelled_at
                      ? "Cancelled"
                      : v.revision === data.active.revision
                        ? "Current"
                        : new Date(v.effective_at) > new Date()
                          ? "Scheduled"
                          : "Previous"}
                  </span>
                </div>
                <p>
                  Effective {new Date(v.effective_at).toLocaleString("en-IE")}{" "}
                  (your local time)
                </p>
                <p>
                  {fields
                    .map(
                      ([key, f]) => `${f.label}: ${format(key, v.values[key])}`,
                    )
                    .join(" · ")}
                </p>
                <button
                  className="text-link"
                  disabled={busy}
                  onClick={() => {
                    setValues(v.values);
                    setMessage(
                      `Revision ${v.revision} loaded into the editor. Save when ready.`,
                    );
                  }}
                >
                  Use these values in draft
                </button>
              </article>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
