"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  articleMinutes,
  type ArticleDocument,
} from "@pitchside/contracts/articles";
import { contentImageURL } from "@pitchside/contracts/site-content";
export type ArticleAPI = (
  path: string,
  method?: string,
  body?: any,
) => Promise<any>;
export function useArticleData(
  api: ArticleAPI,
  path: string,
  version = 0,
): { data?: any; error?: string } {
  const key = JSON.stringify([path, version]);
  const [result, setResult] = useState<{
    key: string;
    api: ArticleAPI;
    data?: any;
    error?: string;
  } | null>(null);
  useEffect(() => {
    let active = true;
    api(path)
      .then((data) => {
        if (active) setResult({ key, api, data });
      })
      .catch((e) => {
        if (active) setResult({ key, api, error: e.message });
      });
    return () => {
      active = false;
    };
  }, [api, path, key]);
  return result?.key === key && result.api === api ? result : {};
}
async function publicAPI(path: string) {
  const r = await fetch("/api" + path);
  if (!r.ok)
    throw new Error(
      r.status === 404
        ? "This article is not available."
        : "Articles could not be loaded. Please retry.",
    );
  return r.json();
}
export function ArticleView({
  document: d,
  preview = false,
}: {
  document: ArticleDocument;
  preview?: boolean;
}) {
  return (
    <article className="article-document">
      <div className="article-kicker">
        {d.category} · {articleMinutes(d)} min read
      </div>
      <h1>{d.title || "Article title"}</h1>
      <p className="article-summary">{d.summary}</p>
      {d.cover && (
        <img
          className="article-cover"
          src={contentImageURL(d.cover, "/api", preview)}
          alt={d.cover_alt}
        />
      )}
      {d.sections.map((s, i) => (
        <section key={i}>
          <h2>{s.heading}</h2>
          {s.body.split(/\n\s*\n/).map((p, n) => (
            <p key={n}>{p}</p>
          ))}
        </section>
      ))}
    </article>
  );
}
export function PublicArticles({ slug }: { slug?: string }) {
  const params = useSearchParams(),
    [retry, setRetry] = useState(0);
  const q = params.get("q") || "",
    page = Math.min(
      10000,
      Math.max(1, Math.floor(Number(params.get("page")) || 1)),
    );
  const { data, error } = useArticleData(
    publicAPI,
    slug
      ? `/v1/articles/${encodeURIComponent(slug)}`
      : "/v1/articles?" + new URLSearchParams({ q, page: String(page) }),
    retry,
  );
  return (
    <main className="container section articles-public">
      {slug ? (
        <Link href="/articles" className="article-back">
          ← All articles
        </Link>
      ) : (
        <>
          <p className="article-kicker">THE PITCHSIDE JOURNAL</p>
          <h1>More ready for matchday.</h1>
          <p className="article-summary">
            Club guides, community stories and news from Pitchside.
          </p>
          <form action="/articles" className="article-search">
            <label>
              Search articles
              <input
                name="q"
                defaultValue={q}
                maxLength={120}
                placeholder="Search a title or category"
              />
            </label>
            <button className="button">Search</button>
          </form>
        </>
      )}
      {error ? (
        <div role="alert">
          <p>{error}</p>
          <button
            className="button secondary"
            onClick={() => setRetry((n) => n + 1)}
          >
            Retry articles
          </button>
        </div>
      ) : !data ? (
        <p role="status">Loading articles…</p>
      ) : slug ? (
        <>
          <ArticleView document={data.document} />
          <p className="muted">
            Published {new Date(data.published_at).toLocaleDateString("en-IE")}
          </p>
        </>
      ) : (
        <>
          {data.items.length === 0 ? (
            <div className="panel padded">
              <h2>No articles yet{q ? " for this search" : ""}</h2>
              <p>
                Explore pitchside cover while our next stories are being
                prepared.
              </p>
              <Link href="/jobs" className="button secondary">
                Explore opportunities
              </Link>
              {q && <Link href="/articles">Clear search</Link>}
            </div>
          ) : (
            <div className="article-grid">
              {data.items.map((r: any) => (
                <Link
                  key={r.id}
                  href={"/articles/" + r.slug}
                  className="article-card"
                >
                  {r.cover ? (
                    <img
                      src={contentImageURL(r.cover, "/api")}
                      alt={r.cover_alt}
                    />
                  ) : (
                    <div className="article-card-art" aria-hidden="true">
                      //
                    </div>
                  )}
                  <div className="article-card-copy">
                    <span className="article-kicker">{r.category}</span>
                    <h2>{r.title}</h2>
                    <p>{r.summary}</p>
                    <span className="article-read">Read article ↗</span>
                  </div>
                </Link>
              ))}
            </div>
          )}
          <nav aria-label="Article pages" className="row wrap">
            <span>
              Page {data.page} of{" "}
              {Math.max(1, Math.ceil(data.total / data.page_size))}
            </span>
            {data.page > 1 && (
              <Link
                className="button secondary"
                href={
                  "/articles?" +
                  new URLSearchParams({ q, page: String(data.page - 1) })
                }
              >
                Previous
              </Link>
            )}
            {data.page * data.page_size < data.total && (
              <Link
                className="button secondary"
                href={
                  "/articles?" +
                  new URLSearchParams({ q, page: String(data.page + 1) })
                }
              >
                Next
              </Link>
            )}
          </nav>
        </>
      )}
    </main>
  );
}
