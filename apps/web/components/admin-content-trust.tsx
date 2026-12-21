"use client";
import { BadgeAwardHistory } from "./badge-award-history";
import { BadgeRuleEditor } from "./badge-rule-editor";
import { ContentImageField } from "./content-image-field";
import { contentImageURL } from "@pitchside/contracts/site-content";
import { useEffect, useState } from "react";
import Link from "next/link";
import {
  contentFields,
  contentDefaults,
} from "@pitchside/contracts/site-content";
const sectionLabel = (value: string) =>
  (
    ({
      about: "About page",
      "how-it-works": "How it works",
      faq: "FAQ introduction",
    }) as Record<string, string>
  )[value] || value;
type Props = {
  view: string;
  api: (path: string, method?: string, body?: any) => Promise<any>;
};
export function AdminContentTrust({ view, api }: Props) {
  const [data, setData] = useState<any>(null),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [version, setVersion] = useState(0);
  const [values, setValues] = useState<Record<string, string>>({}),
    [section, setSection] = useState("Home"),
    [reason, setReason] = useState(""),
    [preview, setPreview] = useState(false);
  useEffect(() => {
    let live = true;
    setData(null);
    setError("");
    api(`/v1/admin/${view}`)
      .then((d) => {
        if (live) {
          setData(d);
          if (view === "content") setValues(d.draft);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [view, api, version]);
  async function act(path: string, body: any, success: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await api(path, "POST", body);
      setVersion((v) => v + 1);
      setMessage(success);
      return true;
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  function submit(
    event: React.FormEvent<HTMLFormElement>,
    path: string,
    success: string,
  ) {
    event.preventDefault();
    const form = event.currentTarget;
    void act(path, Object.fromEntries(new FormData(form)), success).then(
      (ok) => {
        if (ok) form.reset();
      },
    );
  }
  return (
    <div className="stack admin-editor">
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
      {!data && !error && <p role="status">Loading…</p>}
      {data && view === "content" && (
        <>
          <div className="panel padded">
            <h2>Web & app content</h2>
            <p>
              Edit public page introductions, FAQs, homepage sections and the
              app’s buyer banner. Drafts stay private until published to this
              local environment.
            </p>
            <div className="row wrap">
              <Link href="/" target="_blank" className="text-link">
                Open website
              </Link>
              <Link
                href="/?contentPreview=1"
                target="_blank"
                className="text-link"
              >
                View saved draft on website
              </Link>
              <button
                className="button secondary small-button"
                onClick={() => setPreview(!preview)}
              >
                {preview ? "Return to editor" : "Preview draft"}
              </button>
              <span>
                Revision {data.revision} ·{" "}
                {data.published_at
                  ? "Published " + new Date(data.published_at).toLocaleString()
                  : "Using original content"}
              </span>
            </div>
          </div>
          <div className="admin-content-layout">
            <nav aria-label="Content sections">
              {[
                ...new Set(Object.values(contentFields).map((f) => f.section)),
              ].map((s) => (
                <button
                  key={s}
                  className={section === s ? "active" : ""}
                  onClick={() => setSection(s)}
                >
                  {sectionLabel(s)}
                </button>
              ))}
            </nav>
            <section className="panel padded stack">
              <h2>{sectionLabel(section)}</h2>
              <p className="muted">
                {preview
                  ? "Draft preview — not visible to visitors."
                  : "Text is rendered as plain text. Changes keep the existing page layout."}
              </p>
              {Object.entries(contentFields)
                .filter(([, f]) => f.section === section)
                .map(([key, f]) => (
                  <div key={key}>
                    {preview ? (
                      <>
                        <h3>{f.label}</h3>
                        {f.kind === "image" ? (
                          values[key] ? (
                            <img
                              src={contentImageURL(values[key], "/api", true)}
                              alt="Draft app banner"
                              className="admin-content-image"
                            />
                          ) : (
                            <p>Bundled image</p>
                          )
                        ) : (
                          <p className="admin-content-preview">
                            {values[key] ?? f.defaultValue}
                          </p>
                        )}
                      </>
                    ) : (
                      <>
                        {f.kind === "image" ? (
                          <ContentImageField
                            label={f.label}
                            value={values[key] ?? f.defaultValue}
                            onChange={(value) =>
                              setValues((v) => ({ ...v, [key]: value }))
                            }
                            api={api}
                          />
                        ) : (
                          <label>
                            {f.label}
                            <textarea
                              rows={f.defaultValue.length > 140 ? 4 : 2}
                              maxLength={4000}
                              value={values[key] ?? f.defaultValue}
                              onChange={(e) =>
                                setValues({ ...values, [key]: e.target.value })
                              }
                            />
                          </label>
                        )}
                        <button
                          className="text-link"
                          onClick={() =>
                            setValues({
                              ...values,
                              [key]: contentDefaults[key],
                            })
                          }
                        >
                          Restore default
                        </button>
                      </>
                    )}
                  </div>
                ))}
            </section>
          </div>
          <div className="panel padded stack">
            <label>
              Change reason
              <input
                minLength={10}
                maxLength={2000}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Explain what you changed"
              />
            </label>
            <div className="row wrap">
              <button
                className="button secondary"
                disabled={busy || reason.trim().length < 10}
                onClick={() =>
                  act(
                    "/v1/admin/content",
                    {
                      revision: data.revision,
                      values,
                      action: "draft",
                      reason,
                    },
                    "Draft saved. Public content is unchanged.",
                  )
                }
              >
                Save draft
              </button>
              <button
                className="button"
                disabled={busy || reason.trim().length < 10}
                onClick={() =>
                  act(
                    "/v1/admin/content",
                    {
                      revision: data.revision,
                      values,
                      action: "publish",
                      reason,
                    },
                    "Content published locally. Refresh the website or app to see it.",
                  )
                }
              >
                Publish web & app content
              </button>
            </div>
          </div>
          <details className="panel padded">
            <summary>Published revisions ({data.history.length})</summary>
            {data.history.map((h: any) => (
              <div className="admin-item" key={h.id}>
                <span>
                  Revision {h.revision} ·{" "}
                  {new Date(h.created_at).toLocaleString()}
                </span>
                <button
                  className="button secondary small-button"
                  disabled={busy || reason.trim().length < 10}
                  onClick={() =>
                    act(
                      "/v1/admin/content/restore",
                      { revision: data.revision, history_id: h.id, reason },
                      "Revision restored to draft. Review it before publishing.",
                    )
                  }
                >
                  Restore to draft
                </button>
              </div>
            ))}
          </details>
        </>
      )}
      {data && view === "badges" && (
        <>
          <div className="panel padded">
            <h2>Recognition badges</h2>
            <p>
              Create and award community or achievement badges. Professional
              verification remains controlled by current approved credentials.
            </p>
          </div>
          <form
            className="panel padded stack"
            onSubmit={(e) => submit(e, "/v1/admin/badges", "Badge created.")}
          >
            <h3>Create badge</h3>
            <div className="form-grid">
              <label>
                Badge name
                <input name="name" required minLength={3} maxLength={60} />
              </label>
              <label>
                Audience
                <select name="audience">
                  <option value="practitioner">Practitioners</option>
                  <option value="organiser">Organisers</option>
                  <option value="all">Everyone</option>
                </select>
              </label>
            </div>
            <label>
              Description
              <textarea
                name="description"
                required
                minLength={10}
                maxLength={500}
              />
            </label>
            <button className="button" disabled={busy}>
              Create badge
            </button>
          </form>
          {data.badges.map((b: any) => (
            <article className="panel padded stack" key={b.id}>
              <div className="row between">
                <h3>{b.name}</h3>
                <span className="badge">
                  {b.audience} · {b.active ? "Active" : "Inactive"}
                </span>
              </div>
              <p>{b.description}</p>
              <BadgeRuleEditor
                key={`${b.id}:${b.rule_revision}`}
                badge={b}
                api={api}
                busy={busy}
                act={act}
                refresh={() => setVersion((v) => v + 1)}
              />
              {b.active && (
                <form
                  className="stack"
                  onSubmit={(e) =>
                    submit(
                      e,
                      `/v1/admin/badges/${b.id}/award`,
                      "Badge awarded.",
                    )
                  }
                >
                  <label>
                    User ID
                    <input name="user_id" required />
                  </label>
                  <label>
                    Award reason
                    <input
                      name="reason"
                      required
                      minLength={10}
                      maxLength={2000}
                    />
                  </label>
                  <button className="button secondary" disabled={busy}>
                    Award badge
                  </button>
                </form>
              )}
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(
                    `/v1/admin/badges/${b.id}/status`,
                    {
                      active: !b.active,
                      reason: new FormData(e.currentTarget).get("reason"),
                    },
                    "Badge status updated.",
                  );
                }}
              >
                <label>
                  Status change reason
                  <input
                    name="reason"
                    minLength={10}
                    maxLength={2000}
                    required
                  />
                </label>
                <button className="text-link" disabled={busy}>
                  {b.active ? "Deactivate badge" : "Reactivate badge"}
                </button>
              </form>
            </article>
          ))}
          <BadgeAwardHistory
            api={api}
            badges={data.badges}
            busy={busy}
            act={act}
          />
        </>
      )}
    </div>
  );
}
