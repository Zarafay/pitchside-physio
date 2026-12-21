"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { badgeMetrics, type BadgeRule } from "@pitchside/contracts/badge-rules";
const outcomes: Record<string, string> = {
  award: "Would award",
  remove: "Would remove automatic award",
  keep: "Keep automatic award",
  manual_unchanged: "Manual award unchanged",
  blocked: "Staff block prevents award",
  ineligible: "Conditions not met",
  paused: "No change — automation paused",
};
type API = (path: string, method?: string, body?: any) => Promise<any>;
export function BadgeRulePreview({
  badge,
  rules,
  automatic,
  api,
}: {
  badge: any;
  rules: BadgeRule[];
  automatic: boolean;
  api: API;
}) {
  const key = JSON.stringify([
    badge.id,
    badge.rule_revision,
    badge.active,
    rules,
    automatic,
  ]);
  const [loaded, setLoaded] = useState<{
      key: string;
      data: any;
      page: number;
    } | null>(null),
    [error, setError] = useState<{ key: string; message: string } | null>(null),
    [busy, setBusy] = useState(false);
  const active = useRef(true),
    running = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const result = loaded?.key === key ? loaded : null;
  async function preview(after?: string, page = 1) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      const data = await api(
        `/v1/admin/badges/${badge.id}/rules/preview`,
        "POST",
        {
          revision: badge.rule_revision,
          rules,
          automatic,
          ...(after ? { after } : {}),
        },
      );
      if (active.current) setLoaded({ key, data, page });
    } catch (e: any) {
      if (active.current) {
        setLoaded(null);
        setError({ key, message: e.message });
      }
    } finally {
      running.current = false;
      if (active.current) setBusy(false);
    }
  }
  return (
    <section className="badge-rule-results" aria-label="Rule preview">
      <h4>Preview before saving</h4>
      <p>
        Uses the conditions currently in this form. No rules are saved, no
        awards change and no notifications are sent.
      </p>
      <button
        type="button"
        className="button secondary"
        disabled={busy}
        onClick={() => void preview()}
      >
        {busy
          ? "Checking accounts…"
          : result
            ? "Restart preview"
            : "Preview rules"}
      </button>
      {error?.key === key && (
        <p role="alert" className="error-box">
          {error.message}
        </p>
      )}
      {result && (
        <>
          <p role="status">
            Page {result.page} · {result.data.checked} accounts checked on this
            page ·{" "}
            {new Date(result.data.as_of).toLocaleString("en-IE", {
              timeZone: "Europe/Dublin",
            })}{" "}
            (Ireland time)
          </p>
          <p className="muted">
            This is a live, paged preview, not a reserved result. Accounts and
            activity can change before rules run. Staff awards remain under
            manual control.
          </p>
          {(!badge.active || !automatic) && (
            <p className="notice">
              {!badge.active
                ? "This badge is inactive."
                : "Automatic awards are switched off in this form."}{" "}
              Eligibility is shown, but automation would make no changes.
            </p>
          )}
          <ul>
            {Object.entries(outcomes).map(([code, title]) => {
              const count = result.data.items.filter(
                (p: any) => p.outcome === code,
              ).length;
              return count ? (
                <li key={code}>
                  {title}: {count}
                </li>
              ) : null;
            })}
          </ul>
          {result.data.items.map((p: any) => (
            <details className="panel padded" key={p.user_id}>
              <summary>
                {p.full_name} · {outcomes[p.outcome]}
              </summary>
              <p>
                {p.available ? "Account active" : "Account unavailable"} ·{" "}
                {p.matches_audience
                  ? "Audience matches"
                  : "Audience does not match"}{" "}
                · {p.eligible ? "Eligible" : "Not eligible"}
              </p>
              <ul>
                {p.conditions.map((c: any) => (
                  <li key={c.metric}>
                    {badgeMetrics[c.metric as keyof typeof badgeMetrics].label}:{" "}
                    {c.actual ?? "No published rating"} / at least {c.minimum} ·{" "}
                    {c.matched ? "Met" : "Not met"}
                  </li>
                ))}
              </ul>
              <Link
                className="text-link"
                href={`/admin?tab=directory&account=${p.user_id}`}
              >
                Open account workspace
              </Link>
            </details>
          ))}
          <button
            type="button"
            className="button secondary"
            disabled={busy || !result.data.next_cursor}
            onClick={() =>
              void preview(result.data.next_cursor, result.page + 1)
            }
          >
            Next 50 accounts
          </button>
          {!result.data.next_cursor && <p>End of account list.</p>}
        </>
      )}
    </section>
  );
}
