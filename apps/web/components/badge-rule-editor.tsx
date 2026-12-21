"use client";
import { BadgeRulePreview } from "./badge-rule-preview";
import { useState } from "react";
import {
  badgeMetrics,
  type BadgeMetric,
  type BadgeRule,
} from "@pitchside/contracts/badge-rules";
export function BadgeRuleEditor({
  badge,
  busy,
  act,
  refresh,
  api,
}: {
  api: (path: string, method?: string, body?: any) => Promise<any>;
  badge: any;
  busy: boolean;
  act: (path: string, body: any, message: string) => Promise<unknown>;
  refresh: () => void;
}) {
  const [rules, setRules] = useState<BadgeRule[]>(badge.rules);
  const [automatic, setAutomatic] = useState<boolean>(badge.automatic);
  const [reason, setReason] = useState("");
  const metrics = Object.entries(badgeMetrics).filter(
    ([key]) =>
      badge.audience === "practitioner" ||
      !["review_count", "average_rating"].includes(key),
  );
  const running = badge.evaluation_started_at && !badge.evaluation_completed_at;
  return (
    <details className="badge-rule-editor" open={badge.automatic}>
      <summary>
        Automatic award rules{" "}
        <span className="badge">
          {badge.automatic ? "Enabled" : "Manual awards only"}
        </span>
      </summary>
      <form
        className="badge-rule-form"
        onSubmit={(e) => {
          e.preventDefault();
          void act(
            `/v1/admin/badges/${badge.id}/rules`,
            { revision: badge.rule_revision, automatic, rules, reason },
            "Badge rules saved. Enabled rules are queued for evaluation.",
          );
        }}
      >
        <p>
          All conditions must be met. Completed bookings count in the account’s
          current role. Only published practitioner reviews count toward
          ratings.
        </p>
        <label className="check-label">
          <input
            type="checkbox"
            checked={automatic}
            onChange={(e) => setAutomatic(e.target.checked)}
          />{" "}
          Enable automatic awards
        </label>
        {rules.map((rule, index) => (
          <div className="badge-rule-row" key={index}>
            <label>
              Condition {index + 1}
              <select
                value={rule.metric}
                onChange={(e) =>
                  setRules(
                    rules.map((r, i) =>
                      i === index
                        ? { metric: e.target.value as BadgeMetric, minimum: 1 }
                        : r,
                    ),
                  )
                }
              >
                {metrics.map(([key, metric]) => (
                  <option
                    key={key}
                    value={key}
                    disabled={rules.some(
                      (r, i) => i !== index && r.metric === key,
                    )}
                  >
                    {metric.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              At least
              <input
                type="number"
                required
                min={badgeMetrics[rule.metric].step}
                max={badgeMetrics[rule.metric].max}
                step={badgeMetrics[rule.metric].step}
                value={rule.minimum}
                onChange={(e) =>
                  setRules(
                    rules.map((r, i) =>
                      i === index
                        ? { ...r, minimum: Number(e.target.value) }
                        : r,
                    ),
                  )
                }
              />
            </label>
            <button
              className="text-link"
              type="button"
              onClick={() => setRules(rules.filter((_, i) => i !== index))}
              aria-label={`Remove condition ${index + 1}`}
            >
              Remove
            </button>
          </div>
        ))}
        {rules.length < Math.min(3, metrics.length) && (
          <button
            className="button secondary"
            type="button"
            onClick={() => {
              const metric = metrics.find(
                ([key]) => !rules.some((r) => r.metric === key),
              )![0] as BadgeMetric;
              setRules([...rules, { metric, minimum: 1 }]);
            }}
          >
            Add condition
          </button>
        )}
        {rules.some((r) => r.metric === "average_rating") && (
          <p className="muted">
            Include a published review count condition with every rating rule.
          </p>
        )}
        <BadgeRulePreview
          badge={badge}
          rules={rules}
          automatic={automatic}
          api={api}
        />
        <label>
          Reason for rule change
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            required
            minLength={10}
            maxLength={2000}
          />
        </label>
        <button
          className="button"
          disabled={busy || (automatic && !rules.length)}
        >
          Save rules
        </button>
        <p className="muted">
          Rules run daily and after saving. Automatic awards are removed if
          eligibility changes. Manual awards stay under staff control. Turning
          rules off retains existing awards. Staff revocations block automatic
          re-awards; a manual award restores eligibility.
        </p>
      </form>
      <section className="badge-rule-results" aria-label="Evaluation results">
        <h4>Evaluation results</h4>
        <p>
          {!badge.automatic
            ? "Automation is off."
            : !badge.active
              ? "Badge is inactive. Evaluation is paused."
              : running
                ? "Evaluation in progress…"
                : badge.evaluation_completed_at
                  ? `Last completed: ${new Date(badge.evaluation_completed_at).toLocaleString("en-IE")}`
                  : "Queued for evaluation."}
        </p>
        <dl className="badge-rule-counts">
          <div>
            <dt>Checked</dt>
            <dd>{badge.evaluated_count}</dd>
          </div>
          <div>
            <dt>Awarded</dt>
            <dd>{badge.awarded_count}</dd>
          </div>
          <div>
            <dt>Removed</dt>
            <dd>{badge.revoked_count}</dd>
          </div>
        </dl>
        <div className="row wrap">
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={refresh}
          >
            Refresh results
          </button>
          {badge.automatic && badge.active && (
            <button
              type="button"
              className="button secondary"
              disabled={busy || Boolean(running)}
              onClick={() =>
                void act(
                  `/v1/admin/badges/${badge.id}/evaluate`,
                  { reason: "Admin requested a fresh badge evaluation" },
                  "Evaluation queued. Refresh results to see progress.",
                )
              }
            >
              Run rules now
            </button>
          )}
        </div>
      </section>
    </details>
  );
}
