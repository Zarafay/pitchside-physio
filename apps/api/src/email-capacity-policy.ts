import { z } from "zod";
import type { DB } from "./db.ts";
import { emailCapacitySource } from "./email-capacity-observer.ts";

export const emailCapacityPolicy = emailCapacitySource
  .extend({
    enabled: z.boolean(),
    maxPerSecond: z.number().int().min(1).max(1000000),
    maxPerDay: z.number().int().min(1).max(1000000000),
    authReservedSecond: z.number().int().nonnegative(),
    essentialReservedSecond: z.number().int().nonnegative(),
    authReservedDay: z.number().int().nonnegative(),
    essentialReservedDay: z.number().int().nonnegative(),
    refreshSeconds: z.number().int().min(30).max(300),
    freshnessSeconds: z.number().int().min(60).max(900),
  })
  .strict()
  .refine(
    (p) =>
      p.authReservedSecond + p.essentialReservedSecond <= p.maxPerSecond &&
      p.authReservedDay + p.essentialReservedDay <= p.maxPerDay &&
      p.refreshSeconds < p.freshnessSeconds,
  );

/** Owner-context administrative tooling, inside a transaction. Runtime/browser
 * table grants deny configuration. Never clears a pre-existing restore hold.
 */
export async function configureEmailCapacityPolicy(db: DB, input: unknown) {
  const p = emailCapacityPolicy.parse(input);
  await db.query(
    `insert into private.email_capacity_limits(account_id,region,enabled,max_per_second,max_per_day,auth_reserved_second,essential_reserved_second,auth_reserved_day,essential_reserved_day,observed_max_second,observed_max_day,observed_sent_day,observed_at,valid_until,observation_usable,monitoring_enabled)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,0,clock_timestamp(),clock_timestamp()+interval '1 second',false,true)
    on conflict(account_id,region) do update set enabled=excluded.enabled,max_per_second=excluded.max_per_second,max_per_day=excluded.max_per_day,auth_reserved_second=excluded.auth_reserved_second,essential_reserved_second=excluded.essential_reserved_second,auth_reserved_day=excluded.auth_reserved_day,essential_reserved_day=excluded.essential_reserved_day,observation_usable=false,monitoring_enabled=true`,
    [
      p.accountId,
      p.region,
      p.enabled,
      p.maxPerSecond,
      p.maxPerDay,
      p.authReservedSecond,
      p.essentialReservedSecond,
      p.authReservedDay,
      p.essentialReservedDay,
    ],
  );
  await db.query(
    `insert into private.email_capacity_observers(account_id,region,role_name,refresh_seconds,freshness_seconds)
    values($1,$2,$3,$4,$5) on conflict(account_id,region) do update set role_name=excluded.role_name,refresh_seconds=excluded.refresh_seconds,freshness_seconds=excluded.freshness_seconds,revision=private.email_capacity_observers.revision+1,claim_token=null,lease_expires_at=null,next_attempt_at=clock_timestamp()`,
    [
      p.accountId,
      p.region,
      p.observerRole,
      p.refreshSeconds,
      p.freshnessSeconds,
    ],
  );
  return {
    accountId: p.accountId,
    region: p.region,
    enabled: p.enabled,
    observationRequired: true,
  };
}
