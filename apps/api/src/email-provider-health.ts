import { createHash } from "node:crypto";
import { one, type DB } from "./db.ts";
import { observeIncident } from "./operational-incidents.ts";

// Called only inside the owned delivery-finalization transaction. Provider scope
// and ordering come from the immutable, pre-send attempt, never an HTTP body.
export async function recordEmailProviderOutcome(
  db: DB,
  deliveryId: string,
  attemptId: string,
  outcome: "accepted" | "blocked",
) {
  const attempt = await one(
    db,
    `select a.* from private.email_provider_attempts a
    join private.deliveries d on d.id=a.delivery_id
    left join public.notifications n on n.id=d.notification_id
    join private.outbox o on o.id=coalesce(n.event_id,d.invitation_event_id)
    where a.id=$1 and a.delivery_id=$2 and d.email_attempt_token=a.id
      and d.email_provider='ses' and d.email_provider_scope=a.provider_scope
      and o.event_type not like 'ops.%'
      and (($3='accepted' and a.provider_id is not null) or ($3='blocked' and a.provider_id is null))`,
    [attemptId, deliveryId, outcome],
  );
  if (
    !attempt ||
    (attempt.health_outcome && attempt.health_outcome !== outcome)
  )
    return;
  await db.query(
    "update private.email_provider_attempts set health_outcome=$2 where id=$1 and health_outcome is null",
    [attemptId, outcome],
  );
  const sourceKey = createHash("sha256")
    .update(attempt.provider_scope)
    .digest("hex");
  // The upsert serializes all current observations, including healthy sources
  // with no visible incident. A delayed older failure cannot override success.
  const changed = await one(
    db,
    `insert into private.email_provider_health(source_key,source_revision,outcome) values($1,$2,$3)
    on conflict(source_key) do update set source_revision=excluded.source_revision,outcome=excluded.outcome,observed_at=clock_timestamp()
    where private.email_provider_health.source_revision<excluded.source_revision returning source_revision`,
    [sourceKey, attempt.observation_revision, outcome],
  );
  if (!changed) return;
  return observeIncident(db, {
    kind: "ops.email_blocked",
    sourceKey,
    component: "email",
    revision: Number(attempt.observation_revision),
    failing: outcome === "blocked",
  });
}
