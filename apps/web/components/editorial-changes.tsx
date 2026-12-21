"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  useEditorialChanges,
  type EditorialAPI,
} from "@pitchside/contracts/use-editorial-changes";
import {
  editorialSurfaces,
  editorialActions,
  type EditorialSurface,
  type EditorialAction,
} from "@pitchside/contracts/editorial";
const when = (date: string) =>
  new Date(date).toLocaleString("en-IE", { timeZone: "Europe/Dublin" });
export function EditorialChanges({ api }: { api: EditorialAPI }) {
  const params = useSearchParams(),
    id = params.get("change") || undefined,
    surface = Object.hasOwn(editorialSurfaces, params.get("surface") || "")
      ? params.get("surface")!
      : "all",
    page = Math.min(
      10000,
      Math.max(1, Math.floor(Number(params.get("page")) || 1)),
    );
  const { data, error, refresh } = useEditorialChanges(api, surface, page, id),
    href =
      "/admin?" +
      new URLSearchParams({
        tab: "content_changes",
        surface,
        page: String(page),
      });
  return (
    <div className="stack">
      <div className="row wrap">
        {id && (
          <Link href={href} className="button secondary">
            All content changes
          </Link>
        )}
        <button className="button secondary" onClick={refresh}>
          Refresh changes
        </button>
      </div>
      {!id && (
        <form className="article-search" action="/admin">
          <input type="hidden" name="tab" value="content_changes" />
          <label>
            Content type
            <select name="surface" defaultValue={surface}>
              <option value="all">All content</option>
              {Object.entries(editorialSurfaces).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button className="button secondary">Apply filter</button>
        </form>
      )}
      {error ? (
        <p role="alert" className="error-box">
          {error}
        </p>
      ) : !data ? (
        <p role="status">Loading content changes…</p>
      ) : id ? (
        <section className="panel padded stack">
          <span className="article-kicker">
            {editorialSurfaces[data.surface as EditorialSurface]}
          </span>
          <h2>{editorialActions[data.action as EditorialAction]}</h2>
          <p>
            {data.actor_name || "Former administrator"} ·{" "}
            {when(data.created_at)} Ireland
          </p>
          <p>Recorded revision {data.revision}</p>
          <p>
            This is a completed change. The current version may have changed
            since.
          </p>
          <div className="notice">
            <strong>Current state</strong>
            <p>
              Revision {data.current?.revision}
              {data.surface !== "content"
                ? ` · ${data.current?.is_published ? "Published version " + data.current.published_revision : "Unpublished"}`
                : ""}
            </p>
          </div>
          <Link href={data.editor_href} className="button">
            Open editor
          </Link>
        </section>
      ) : (
        <>
          <div className="panel article-admin-list">
            {!data.items.length && <p>No content changes match this filter.</p>}
            {data.items.map((c: any) => (
              <Link key={c.id} href={href + "&change=" + c.id}>
                <div>
                  <strong>
                    {editorialSurfaces[c.surface as EditorialSurface]} ·{" "}
                    {editorialActions[c.action as EditorialAction]}
                  </strong>
                  <small>
                    {c.actor_name || "Former administrator"} ·{" "}
                    {when(c.created_at)} Ireland
                  </small>
                </div>
                <span>Revision {c.revision}</span>
                <span>Review →</span>
              </Link>
            ))}
          </div>
          <nav className="row wrap" aria-label="Content change pages">
            <span>
              Page {data.page} of {Math.max(1, Math.ceil(data.total / 25))}
            </span>
            {[data.page - 1, data.page + 1].map(
              (p) =>
                p >= 1 &&
                p <= Math.ceil(data.total / 25) && (
                  <Link
                    key={p}
                    className="button secondary"
                    href={
                      "/admin?" +
                      new URLSearchParams({
                        tab: "content_changes",
                        surface,
                        page: String(p),
                      })
                    }
                  >
                    {p < data.page ? "Previous changes" : "Next changes"}
                  </Link>
                ),
            )}
          </nav>
        </>
      )}
    </div>
  );
}
