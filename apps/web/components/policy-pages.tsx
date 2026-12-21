"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  policyDefaults,
  policyPageSlugs,
  policyNotice,
  type PolicyDocument,
  type PolicySlug,
} from "@pitchside/contracts/policy-pages";
export function PolicyDocumentView({ document }: { document: PolicyDocument }) {
  return (
    <article className="policy-document">
      <h1>{document.title}</h1>
      <p className="policy-introduction">{document.introduction}</p>
      <p className="notice">{policyNotice}</p>
      <nav aria-label="On this page" className="policy-contents">
        <strong>On this page</strong>
        {document.sections.map((s, i) => (
          <a key={i} href={`#policy-section-${i}`}>
            {s.heading}
          </a>
        ))}
      </nav>
      {document.sections.map((s, i) => (
        <section key={i} id={`policy-section-${i}`}>
          <h2>{s.heading}</h2>
          {s.body.split(/\n\s*\n/).map((p, n) => (
            <p className="policy-paragraph" key={n}>
              {p}
            </p>
          ))}
        </section>
      ))}
    </article>
  );
}
export function PublicPolicyPage({ slug }: { slug: PolicySlug }) {
  const search = useSearchParams(),
    preview = search.get("policyPreview") === "1";
  const [response, setResponse] = useState<any>(null),
    [retry, setRetry] = useState(0),
    [pricing, setPricing] = useState<any>(null);
  const requestKey = `${slug}:${preview}:${retry}`;
  const result = response?.key === requestKey ? response.data : null;
  const error = response?.key === requestKey ? response.error : "";
  useEffect(() => {
    let live = true;
    fetch(
      preview
        ? `/api/v1/admin/policy-pages/${slug}`
        : `/api/v1/policy-pages/${slug}`,
    )
      .then(async (r) => {
        if (!r.ok)
          throw new Error(
            preview
              ? "Private preview requires verified administrator access."
              : "This policy could not be loaded. Please retry.",
          );
        return r.json();
      })
      .then((d) => {
        if (live) {
          setResponse({ key: requestKey, data: d });
        }
      })
      .catch((e) => {
        if (live) setResponse({ key: requestKey, error: e.message });
      });
    fetch("/api/v1/marketplace-policy")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (live) setPricing(d);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [slug, preview, retry, requestKey]);
  return (
    <main className="container section policy-layout">
      <nav className="policy-page-menu" aria-label="Policy pages">
        {policyPageSlugs.map((s) => (
          <Link
            key={s}
            href={s === "platform" ? "/policies" : `/policies/${s}`}
            aria-current={s === slug ? "page" : undefined}
          >
            {policyDefaults[s].title}
          </Link>
        ))}
        <Link href="/contact">Contact support</Link>
      </nav>
      <div className="panel padded">
        {preview && (
          <p role="status" className="admin-draft-preview-banner">
            Private saved draft preview · not published
          </p>
        )}
        {error ? (
          <div role="alert">
            <p>{error}</p>
            <button
              className="button secondary"
              onClick={() => setRetry((n) => n + 1)}
            >
              Retry policy
            </button>
          </div>
        ) : result ? (
          <>
            <PolicyDocumentView
              document={preview ? result.draft : result.document}
            />
            <p className="small muted">
              {preview
                ? `Draft revision ${result.revision}`
                : result.published_at
                  ? `Published revision ${result.revision} · ${new Date(result.published_at).toLocaleDateString("en-IE")}`
                  : "Original development notes"}
            </p>
            {(slug === "platform" || slug === "cancellation") && (
              <aside className="notice">
                <strong>Current preview prices</strong>
                <p>
                  {pricing
                    ? `Fixture platform fee: €${(pricing.fixturePlatformFeeMinor / 100).toFixed(2)}. Advert test price: €${(pricing.advertPriceMinor / 100).toFixed(2)} for ${pricing.advertDurationDays} days.`
                    : "Current prices are temporarily unavailable."}
                </p>
                <p>
                  Prices follow marketplace settings; editing this page does not
                  change checkout fees.
                </p>
              </aside>
            )}
          </>
        ) : (
          <p role="status">Loading policy…</p>
        )}
      </div>
    </main>
  );
}
