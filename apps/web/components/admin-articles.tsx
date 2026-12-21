"use client";
import { useState } from "react";
import Link from "next/link";
import { useSearchParams, useRouter } from "next/navigation";
import {
  emptyArticle,
  type ArticleDocument,
} from "@pitchside/contracts/articles";
import { ArticleView, useArticleData, type ArticleAPI } from "./articles";
import { ContentImageField } from "./content-image-field";
export function AdminArticles({ api }: { api: ArticleAPI }) {
  const params = useSearchParams(),
    id = params.get("article");
  return id ? (
    <ArticleEditor key={id} id={id} api={api} />
  ) : (
    <ArticleList api={api} />
  );
}
function ArticleList({ api }: { api: ArticleAPI }) {
  const params = useSearchParams(),
    q = params.get("q") || "",
    status = ["draft", "published"].includes(params.get("status") || "")
      ? params.get("status")!
      : "all",
    page = Math.min(
      10000,
      Math.max(1, Math.floor(Number(params.get("page")) || 1)),
    );
  const [refresh, setRefresh] = useState(0),
    { data, error } = useArticleData(
      api,
      "/v1/admin/articles?" +
        new URLSearchParams({ q, status, page: String(page) }),
      refresh,
    );
  return (
    <div className="stack">
      <div className="row wrap">
        <Link href="/admin?tab=articles&article=new" className="button">
          Create article
        </Link>
        <Link href="/articles" className="button secondary">
          View journal
        </Link>
        <button
          className="button secondary"
          onClick={() => setRefresh((v) => v + 1)}
        >
          Refresh articles
        </button>
      </div>
      <form className="article-search" action="/admin">
        <input type="hidden" name="tab" value="articles" />
        <label>
          Search title or category
          <input name="q" defaultValue={q} maxLength={120} />
        </label>
        <label>
          Status
          <select name="status" defaultValue={status}>
            <option value="all">All articles</option>
            <option value="draft">Unpublished</option>
            <option value="published">Published</option>
          </select>
        </label>
        <button className="button secondary">Apply filters</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p role="status">Loading articles…</p>}
      {data && (
        <>
          <div className="panel article-admin-list">
            {!data.items.length && (
              <p>No matching articles. Create a draft to get started.</p>
            )}
            {data.items.map((r: any) => (
              <Link key={r.id} href={"/admin?tab=articles&article=" + r.id}>
                <div>
                  <strong>{r.title}</strong>
                  <small>
                    {r.category} · /articles/{r.slug}
                  </small>
                </div>
                <span>
                  {r.is_published ? "Published" : "Unpublished"} · revision{" "}
                  {r.revision}
                </span>
                <span>Edit →</span>
              </Link>
            ))}
          </div>
          <nav aria-label="Admin article pages" className="row wrap">
            <span>
              Page {data.page} of{" "}
              {Math.max(1, Math.ceil(data.total / data.page_size))}
            </span>
            {[data.page - 1, data.page + 1].map(
              (p) =>
                p >= 1 &&
                p <= Math.ceil(data.total / data.page_size) && (
                  <Link
                    key={p}
                    className="button secondary"
                    href={
                      "/admin?" +
                      new URLSearchParams({
                        tab: "articles",
                        q,
                        status,
                        page: String(p),
                      })
                    }
                  >
                    {p < data.page ? "Previous" : "Next"}
                  </Link>
                ),
            )}
          </nav>
        </>
      )}
    </div>
  );
}
function ArticleEditor({ api, id }: { api: ArticleAPI; id: string }) {
  const [refresh, setRefresh] = useState(0);
  // A new editor has no server record yet; load the list only to validate access.
  const { data, error } = useArticleData(
    api,
    id === "new"
      ? "/v1/admin/articles?page=1"
      : `/v1/admin/articles/${encodeURIComponent(id)}`,
    refresh,
  );
  if (error)
    return (
      <div role="alert">
        <p>{error}</p>
        <button
          className="button secondary"
          onClick={() => setRefresh((v) => v + 1)}
        >
          Retry editor
        </button>
        <Link href="/admin?tab=articles">All articles</Link>
      </div>
    );
  if (!data) return <p role="status">Loading editor…</p>;
  return (
    <EditorForm
      key={id + ":" + refresh}
      api={api}
      record={id === "new" ? null : data}
      reload={() => setRefresh((v) => v + 1)}
    />
  );
}
function EditorForm({
  api,
  record,
  reload,
}: {
  api: ArticleAPI;
  record: any;
  reload: () => void;
}) {
  const router = useRouter(),
    [id] = useState(() => record?.id || crypto.randomUUID()),
    [current, setCurrent] = useState(record),
    [doc, setDoc] = useState<ArticleDocument>(record?.draft || emptyArticle),
    [slug, setSlug] = useState(record?.slug || ""),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [preview, setPreview] = useState(false),
    [historyPage, setHistoryPage] = useState(1),
    [historyRetry, setHistoryRetry] = useState(0),
    [version, setVersion] = useState<any>(null);
  const dirty =
      !current || JSON.stringify(doc) !== JSON.stringify(current.draft),
    why = reason.trim().length >= 10;
  const history = useArticleData(
    api,
    current
      ? `/v1/admin/articles/${id}/history?page=${historyPage}`
      : "/v1/admin/articles?page=1",
    (current?.revision || 0) + historyRetry,
  );
  function field<K extends keyof ArticleDocument>(k: K, v: ArticleDocument[K]) {
    setDoc((d) => ({ ...d, [k]: v }));
    setNotice("");
  }
  async function mutate(action: string, history_id?: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await api(`/v1/admin/articles/${id}/${action}`, "POST", {
        revision: current?.revision || 0,
        reason,
        ...(action === "draft"
          ? { slug, document: doc }
          : action === "restore"
            ? { history_id }
            : {}),
      });
      setCurrent(next);
      setDoc(next.draft);
      setReason("");
      setVersion(null);
      setNotice(
        action === "publish"
          ? "Article published on the local website and app."
          : action === "unpublish"
            ? "Article unpublished. Readers can no longer open it."
            : action === "restore"
              ? "Revision restored to draft. Publish when ready."
              : "Draft saved.",
      );
      if (!record) router.replace("/admin?tab=articles&article=" + id);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  async function inspect(historyId: string) {
    setError("");
    setBusy(true);
    try {
      setVersion(await api(`/v1/admin/articles/${id}/history/${historyId}`));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack article-editor">
      <div className="row wrap">
        <Link href="/admin?tab=articles" className="button secondary">
          ← All articles
        </Link>
        <button
          className="button secondary"
          onClick={() => setPreview((v) => !v)}
        >
          {preview ? "Continue editing" : "Preview draft"}
        </button>
        {current?.published && (
          <Link href={"/articles/" + slug} className="button secondary">
            View published article
          </Link>
        )}
      </div>
      {error && (
        <div role="alert" className="error-box">
          <p>{error}</p>
          <button className="button secondary" onClick={reload}>
            Discard local changes and reload
          </button>
        </div>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      <p className="muted">
        {current
          ? `Revision ${current.revision} · ${current.published ? "Published version " + current.published_revision : "Unpublished"}`
          : "New private draft"}
        {dirty ? " · Unsaved changes" : ""}
      </p>
      {preview ? (
        <div className="panel padded">
          <p className="notice">
            Private editor preview · publish saved changes when ready
          </p>
          <ArticleView document={doc} preview />
        </div>
      ) : (
        <fieldset disabled={busy} className="article-fields">
          <label>
            Article title
            <input
              value={doc.title}
              maxLength={160}
              onChange={(e) => field("title", e.target.value)}
            />
          </label>
          <label>
            Article URL
            <input
              value={slug}
              maxLength={100}
              disabled={!!current}
              onChange={(e) => setSlug(e.target.value)}
            />
            <small>
              Lowercase words separated by hyphens. Fixed after first save.
            </small>
          </label>
          <label>
            Category
            <input
              value={doc.category}
              maxLength={60}
              onChange={(e) => field("category", e.target.value)}
            />
          </label>
          <label>
            Summary
            <textarea
              value={doc.summary}
              maxLength={600}
              rows={3}
              onChange={(e) => field("summary", e.target.value)}
            />
          </label>
          <ContentImageField
            label="Article cover"
            value={doc.cover}
            onChange={(v) => field("cover", v)}
            api={api}
          />
          <label>
            Cover description
            <input
              value={doc.cover_alt}
              maxLength={240}
              onChange={(e) => field("cover_alt", e.target.value)}
            />
          </label>
          {doc.sections.map((s, i) => (
            <section key={i} className="panel padded stack">
              <h3>Section {i + 1}</h3>
              <label>
                Section {i + 1} heading
                <input
                  value={s.heading}
                  maxLength={160}
                  onChange={(e) =>
                    field(
                      "sections",
                      doc.sections.map((a, n) =>
                        n === i ? { ...a, heading: e.target.value } : a,
                      ),
                    )
                  }
                />
              </label>
              <label>
                Section {i + 1} text
                <textarea
                  value={s.body}
                  rows={7}
                  maxLength={12000}
                  onChange={(e) =>
                    field(
                      "sections",
                      doc.sections.map((a, n) =>
                        n === i ? { ...a, body: e.target.value } : a,
                      ),
                    )
                  }
                />
              </label>
              <div className="row wrap">
                <button
                  type="button"
                  className="button secondary"
                  disabled={!i}
                  onClick={() => {
                    const a = [...doc.sections];
                    [a[i - 1], a[i]] = [a[i], a[i - 1]];
                    field("sections", a);
                  }}
                >
                  Move up
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={i === doc.sections.length - 1}
                  onClick={() => {
                    const a = [...doc.sections];
                    [a[i + 1], a[i]] = [a[i], a[i + 1]];
                    field("sections", a);
                  }}
                >
                  Move down
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={doc.sections.length === 1}
                  onClick={() =>
                    field(
                      "sections",
                      doc.sections.filter((_, n) => n !== i),
                    )
                  }
                >
                  Remove section
                </button>
              </div>
            </section>
          ))}
          <button
            type="button"
            className="button secondary"
            disabled={doc.sections.length >= 30}
            onClick={() =>
              field("sections", [...doc.sections, { heading: "", body: "" }])
            }
          >
            Add section
          </button>
        </fieldset>
      )}
      <label>
        Reason for change
        <textarea
          value={reason}
          maxLength={2000}
          onChange={(e) => setReason(e.target.value)}
          placeholder="At least 10 characters; stored in private history"
        />
      </label>
      <div className="row wrap">
        <button
          className="button"
          disabled={busy || !why || !dirty}
          onClick={() => mutate("draft")}
        >
          Save draft
        </button>
        <button
          className="button"
          disabled={busy || !why || dirty || !current}
          onClick={() => mutate("publish")}
        >
          Publish saved draft
        </button>
        <button
          className="button secondary"
          disabled={busy || !why || !current?.published || dirty}
          onClick={() => mutate("unpublish")}
        >
          Unpublish article
        </button>
      </div>
      <p className="muted">
        Save changes before publishing. Publishing updates the local journal; it
        does not send a subscriber broadcast.
      </p>
      {current && (
        <section className="stack">
          <h2>Version history</h2>
          <button
            className="button secondary"
            onClick={() => setHistoryRetry((n) => n + 1)}
          >
            Refresh versions
          </button>
          {history.error && <p role="alert">{history.error}</p>}
          {history.data?.items?.map((h: any) => (
            <div key={h.id} className="panel padded">
              <strong>
                Revision {h.revision} · {h.action}
              </strong>
              <p>
                {h.actor_name || "Former administrator"} ·{" "}
                {new Date(h.created_at).toLocaleString("en-IE")}
              </p>
              <p>{h.reason}</p>
              <button
                disabled={busy}
                className="button secondary"
                onClick={() => inspect(h.id)}
              >
                Preview revision {h.revision}
              </button>
            </div>
          ))}
          {history.data && (
            <nav className="row wrap" aria-label="Article history pages">
              <button
                className="button secondary"
                disabled={historyPage <= 1}
                onClick={() => setHistoryPage((n) => n - 1)}
              >
                Previous versions
              </button>
              <span>Page {history.data.page}</span>
              <button
                className="button secondary"
                disabled={history.data.page * 20 >= history.data.total}
                onClick={() => setHistoryPage((n) => n + 1)}
              >
                Next versions
              </button>
            </nav>
          )}
          {version && (
            <div className="panel padded stack">
              <h3>Saved revision {version.revision}</h3>
              <ArticleView document={version.document} preview />
              <button
                className="button secondary"
                disabled={busy || !why || dirty}
                onClick={() => mutate("restore", version.id)}
              >
                Restore revision {version.revision} to draft
              </button>
              <button
                className="button secondary"
                onClick={() => setVersion(null)}
              >
                Close revision preview
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
