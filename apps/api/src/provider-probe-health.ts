import { createHash } from "node:crypto";
import { provisionalPolicy } from "@pitchside/contracts/policies";
import { one, pool, transaction } from "./db.ts";
import { observeIncident } from "./operational-incidents.ts";

export type ProviderProbe = {
  family: "work-queue" | "ses-feedback";
  scope: string;
  service?: "work_queue" | "notification_queue" | "email_queue";
  role: "publisher" | "consumer";
  operation?: "preflight" | "publish" | "receive" | "acknowledge" | "defer";
};
export const providerOperations = [
  "preflight",
  "publish",
  "receive",
  "acknowledge",
  "defer",
] as const;
export function providerProbeKey(source: ProviderProbe) {
  const identity = [source.family, source.scope, source.role];
  // Preserve existing preflight source identities across this extension.
  if (source.operation && source.operation !== "preflight")
    identity.push(source.operation);
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
export class InvalidProviderResponse extends Error {
  constructor() {
    super("Provider operation returned an invalid response");
  }
}
// Only recognized transport/service availability errors count. Identity,
// access-policy and payload validation errors must not imply an outage/recovery.
function availabilityFailure(error: any) {
  const status = error?.$metadata?.httpStatusCode;
  return (
    error instanceof InvalidProviderResponse ||
    [500, 502, 503, 504, 429].includes(status) ||
    (status === 400 &&
      ["RequestThrottled", "Throttling", "ThrottlingException"].includes(
        error?.name,
      )) ||
    (!status &&
      ([
        "ECONNECTION",
        "ECONNRESET",
        "ECONNREFUSED",
        "ETIMEDOUT",
        "ENOTFOUND",
        "EAI_AGAIN",
      ].includes(error?.code) ||
        ["TimeoutError", "AbortError"].includes(error?.name)))
  );
}
// Availability tracking is secondary to a potentially irreversible operation.
// Preserve its exact result/error if sequence allocation or observation storage
// fails. Never resubmit provider IO to retry an observation.
export async function runProviderOperation<T>(
  source: ProviderProbe,
  operation: () => Promise<T>,
): Promise<T> {
  let revision: number | null = null;
  const report = () => console.error("Provider health observation unavailable");
  try {
    revision = Number(
      (
        await one(
          pool,
          "select nextval('private.operational_observation_revision') revision",
        )
      ).revision,
    );
  } catch {
    report();
  }
  const observe = async (failing: boolean) => {
    if (revision === null) return;
    try {
      await record(source, revision, failing);
    } catch {
      report();
    }
  };
  let value: T;
  try {
    value = await operation();
  } catch (error) {
    if (availabilityFailure(error)) await observe(true);
    throw error;
  }
  await observe(false);
  return value;
}
async function record(
  source: ProviderProbe,
  revision: number,
  failing: boolean,
) {
  const key = providerProbeKey(source);
  return transaction(async (db) => {
    // Health contention must not consume a queue message's visibility lease.
    // These limits are transaction-local and do not change domain transactions.
    await db.query(
      "select set_config('lock_timeout','500ms',true),set_config('statement_timeout','1500ms',true)",
    );
    await db.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
      `provider-probe:${key}`,
    ]);
    const previous = await one(
      db,
      "select *, clock_timestamp() observed_now from private.provider_probe_health where source_key=$1 for update",
      [key],
    );
    if (previous && Number(previous.source_revision) >= revision) return;
    const now =
      previous?.observed_now ??
      (await one(db, "select clock_timestamp() now")).now;
    const continuing =
      failing &&
      previous?.consecutive_failures > 0 &&
      new Date(now).getTime() - new Date(previous.last_failure_at).getTime() <=
        previous.window_seconds * 1000;
    const threshold = continuing
      ? previous.failure_threshold
      : provisionalPolicy.providerFailureThreshold;
    const window = continuing
      ? previous.window_seconds
      : provisionalPolicy.providerFailureWindowSeconds;
    const policy = continuing
      ? previous.policy_version
      : provisionalPolicy.providerFailurePolicyVersion;
    const count = failing
      ? Math.min(threshold, continuing ? previous.consecutive_failures + 1 : 1)
      : 0;
    await db.query(
      `insert into private.provider_probe_health(source_key,source_revision,consecutive_failures,last_failure_at,observed_at,failure_threshold,window_seconds,policy_version)
      values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(source_key) do update set source_revision=excluded.source_revision,consecutive_failures=excluded.consecutive_failures,last_failure_at=excluded.last_failure_at,observed_at=excluded.observed_at,failure_threshold=excluded.failure_threshold,window_seconds=excluded.window_seconds,policy_version=excluded.policy_version`,
      [
        key,
        revision,
        count,
        failing ? now : null,
        now,
        threshold,
        window,
        policy,
      ],
    );
    // A gap in observations restarts the failure streak, but cannot recover an
    // already-open outage. Recovery requires a fully validated successful probe.
    if (!failing || count >= threshold)
      await observeIncident(db, {
        kind: "ops.provider_outage",
        sourceKey: key,
        component: "worker",
        revision,
        failing,
        source: {
          service:
            source.family === "ses-feedback"
              ? "email_feedback"
              : (source.service ?? "work_queue"),
          role: source.role,
          operation: source.operation ?? "preflight",
        },
      });
  });
}
export async function runProviderProbe<T>(
  source: ProviderProbe,
  probe: () => Promise<T>,
): Promise<T> {
  const revision = Number(
    (
      await one(
        pool,
        "select nextval('private.operational_observation_revision') revision",
      )
    ).revision,
  );
  let value: T;
  try {
    value = await probe();
  } catch (error) {
    if (availabilityFailure(error)) await record(source, revision, true);
    throw error;
  }
  await record(source, revision, false);
  return value;
}
