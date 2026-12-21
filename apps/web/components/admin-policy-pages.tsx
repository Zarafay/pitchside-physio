"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  isPolicySlug,
  policyDefaults,
  policyPageSlugs,
  type PolicySlug,
  type PolicyDocument,
} from "@pitchside/contracts/policy-pages";
import { PolicyDocumentView } from "./policy-pages";
type API = (path: string, method?: string, body?: any) => Promise<any>;
export function AdminPolicyPages({ api }: { api: API }) {
  const params = useSearchParams();
  const [slug, setSlug] = useState<PolicySlug>(() =>
      isPolicySlug(params.get("policy") || "")
        ? (params.get("policy") as PolicySlug)
        : "platform",
    ),
    [dirty, setDirty] = useState(false),
    [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  return (
    <div className="stack">
      <p>
        Edit each page independently. Saved drafts stay private. Publish affects
        this local website and app only.
      </p>
      <label>
        Policy page
        <select
          value={slug}
          disabled={saving}
          onChange={(e) => {
            if (
              !dirty ||
              window.confirm("Discard unsaved changes to this page?")
            ) {
              setDirty(false);
              setSlug(e.target.value as PolicySlug);
            }
          }}
        >
          {policyPageSlugs.map((s) => (
            <option value={s} key={s}>
              {policyDefaults[s].title}
            </option>
          ))}
        </select>
      </label>
      <Editor
        key={slug}
        slug={slug}
        api={api}
        onDirty={setDirty}
        onBusy={setSaving}
      />
    </div>
  );
}
function Editor({
  slug,
  api,
  onDirty,
  onBusy,
}: {
  slug: PolicySlug;
  api: API;
  onDirty: (dirty: boolean) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [record, setRecord] = useState<any>(null),
    [draft, setDraft] = useState<PolicyDocument | null>(null),
    [error, setError] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    [reason, setReason] = useState(""),
    [preview, setPreview] = useState(false),
    [history, setHistory] = useState<any>(null),
    [page, setPage] = useState(1),
    [reload, setReload] = useState(0),
    [historical, setHistorical] = useState<any>(null);
  useEffect(() => {
    let live = true;
    api(`/v1/admin/policy-pages/${slug}`)
      .then((d) => {
        if (live) {
          setRecord(d);
          setDraft(d.draft);
          setError("");
          onDirty(false);
        }
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [slug, api, onDirty, reload]);
  useEffect(() => {
    let live = true;
    api(`/v1/admin/policy-pages/${slug}/history?page=${page}`)
      .then((d) => {
        if (live) setHistory(d);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [slug, api, page, record?.revision]);
  const edit = (next: PolicyDocument) => {
    setDraft(next);
    setMessage("");
    onDirty(true);
  };
  async function save(action: string, historyId?: string) {
    if (busy || !record) return;
    setBusy(true);
    onBusy(true);
    setError("");
    setMessage("");
    try {
      const next = await api(
        `/v1/admin/policy-pages/${slug}/${action}`,
        "POST",
        {
          revision: record.revision,
          reason,
          ...(historyId ? { history_id: historyId } : { document: draft }),
        },
      );
      setRecord(next);
      setDraft(next.draft);
      onDirty(false);
      setHistorical(null);
      setMessage(
        action === "publish"
          ? "Page published locally."
          : action === "restore"
            ? "Version restored to draft. Published page is unchanged."
            : "Draft saved. Published page is unchanged.",
      );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }
  async function readVersion(id: string) {
    setBusy(true);
    onBusy(true);
    try {
      setHistorical(await api(`/v1/admin/policy-pages/${slug}/history/${id}`));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }
  function move(index: number, by: number) {
    if (!draft) return;
    const sections = [...draft.sections];
    [sections[index], sections[index + by]] = [
      sections[index + by],
      sections[index],
    ];
    edit({ ...draft, sections });
  }
  return (
    <div className="stack admin-editor">
      {error && (
        <div role="alert" className="error-box">
          {error}
          <button
            className="text-link"
            onClick={() => {
              if (
                window.confirm(
                  "Reload saved draft and discard unsaved changes?",
                )
              )
                setReload((v) => v + 1);
            }}
          >
            Reload saved page
          </button>
        </div>
      )}
      {message && (
        <p role="status" className="notice">
          {message}
        </p>
      )}
      {!draft && !error && <p role="status">Loading editor…</p>}
      {draft && record && (
        <>
          <div className="panel padded row wrap">
            <span>
              Draft revision {record.revision} ·{" "}
              {record.published_revision
                ? `Published revision ${record.published_revision}`
                : "Original development notes"}
            </span>
            <Link
              className="text-link"
              target="_blank"
              href={`${slug === "platform" ? "/policies" : `/policies/${slug}`}?policyPreview=1`}
            >
              Open saved draft preview
            </Link>
            <Link
              className="text-link"
              target="_blank"
              href={slug === "platform" ? "/policies" : `/policies/${slug}`}
            >
              Open published page
            </Link>
            <button
              className="button secondary small-button"
              onClick={() => setPreview(!preview)}
            >
              {preview ? "Edit page" : "Preview changes"}
            </button>
          </div>
          {preview ? (
            <div className="panel padded">
              <PolicyDocumentView document={draft} />
            </div>
          ) : (
            <div className="panel padded stack">
              <label>
                Page title
                <input
                  disabled={busy}
                  maxLength={160}
                  value={draft.title}
                  onChange={(e) => edit({ ...draft, title: e.target.value })}
                />
              </label>
              <label>
                Introduction
                <textarea
                  disabled={busy}
                  rows={3}
                  maxLength={1200}
                  value={draft.introduction}
                  onChange={(e) =>
                    edit({ ...draft, introduction: e.target.value })
                  }
                />
              </label>
              <p className="muted">
                Plain text only. Separate paragraphs with an empty line. Up to
                30 sections.
              </p>
              {draft.sections.map((section, i) => (
                <fieldset className="policy-section-editor stack" key={i}>
                  <legend>Section {i + 1}</legend>
                  <label>
                    Section {i + 1} heading
                    <input
                      disabled={busy}
                      maxLength={160}
                      value={section.heading}
                      onChange={(e) =>
                        edit({
                          ...draft,
                          sections: draft.sections.map((s, n) =>
                            n === i ? { ...s, heading: e.target.value } : s,
                          ),
                        })
                      }
                    />
                  </label>
                  <label>
                    Section {i + 1} text
                    <textarea
                      disabled={busy}
                      rows={6}
                      maxLength={12000}
                      value={section.body}
                      onChange={(e) =>
                        edit({
                          ...draft,
                          sections: draft.sections.map((s, n) =>
                            n === i ? { ...s, body: e.target.value } : s,
                          ),
                        })
                      }
                    />
                  </label>
                  <div className="row wrap">
                    <button
                      className="button secondary small-button"
                      disabled={busy || i === 0}
                      onClick={() => move(i, -1)}
                    >
                      Move section {i + 1} up
                    </button>
                    <button
                      className="button secondary small-button"
                      disabled={busy || i === draft.sections.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      Move section {i + 1} down
                    </button>
                    <button
                      className="text-link"
                      disabled={busy || draft.sections.length === 1}
                      onClick={() =>
                        edit({
                          ...draft,
                          sections: draft.sections.filter((_, n) => n !== i),
                        })
                      }
                    >
                      Remove section {i + 1}
                    </button>
                  </div>
                </fieldset>
              ))}
              <button
                className="button secondary"
                disabled={busy || draft.sections.length >= 30}
                onClick={() =>
                  edit({
                    ...draft,
                    sections: [...draft.sections, { heading: "", body: "" }],
                  })
                }
              >
                Add section
              </button>
            </div>
          )}
          <div className="panel padded stack">
            <label>
              Change reason
              <input
                disabled={busy}
                minLength={10}
                maxLength={2000}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <div className="row wrap">
              <button
                className="button secondary"
                disabled={busy || reason.trim().length < 10}
                onClick={() => save("draft")}
              >
                Save page draft
              </button>
              <button
                className="button"
                disabled={busy || reason.trim().length < 10}
                onClick={() => save("publish")}
              >
                Publish this page locally
              </button>
            </div>
          </div>
          <section className="panel padded stack">
            <h2>Page history</h2>
            <p>
              Drafts, publications and restores are recorded. Restore creates a
              new draft and keeps the public page unchanged.
            </p>
            {historical && (
              <div className="policy-history-preview">
                <h3>
                  Revision {historical.revision} · {historical.action}
                </h3>
                <PolicyDocumentView document={historical.document} />
                <button
                  className="button secondary"
                  disabled={busy || reason.trim().length < 10}
                  onClick={() => save("restore", historical.id)}
                >
                  Restore revision {historical.revision} to draft
                </button>
                <button
                  className="text-link"
                  onClick={() => setHistorical(null)}
                >
                  Close revision
                </button>
              </div>
            )}
            {history?.items.map((h: any) => (
              <div className="policy-history-row" key={h.id}>
                <div>
                  <strong>
                    Revision {h.revision} · {h.action}
                  </strong>
                  <p>{h.reason}</p>
                  <small>
                    {h.actor_name || "Former administrator"} ·{" "}
                    {new Date(h.created_at).toLocaleString("en-IE")}
                  </small>
                </div>
                <button
                  className="button secondary small-button"
                  disabled={busy}
                  onClick={() => readVersion(h.id)}
                >
                  View revision {h.revision}
                </button>
              </div>
            ))}
            {history && !history.total && <p>No saved revisions yet.</p>}
            {history && (
              <div className="row wrap">
                <button
                  className="button secondary small-button"
                  disabled={history.page <= 1}
                  onClick={() => setPage(history.page - 1)}
                >
                  Previous versions
                </button>
                <span>
                  Page {history.page} · {history.total} versions
                </span>
                <button
                  className="button secondary small-button"
                  disabled={history.page * 20 >= history.total}
                  onClick={() => setPage(history.page + 1)}
                >
                  Next versions
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
