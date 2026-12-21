import { pool } from "../../apps/api/src/db.ts";

// Explicit disposable offline policies for intercepted SES contract suites.
// INSERT (not upsert) refuses to replace a policy owned by another run.
export function offlineEmailCapacityPolicy() {
  const owned: [string, string][] = [];
  return {
    async setup() {
      for (const [account, region] of [
        ["123456789012", "eu-west-1"],
        ["123456789012", "eu-central-1"],
        ["999999999999", "eu-west-1"],
      ]) {
        await pool.query(
          `insert into private.email_capacity_limits
          (account_id,region,enabled,max_per_second,max_per_day,
          auth_reserved_second,essential_reserved_second,auth_reserved_day,essential_reserved_day,
          observed_max_second,observed_max_day,observed_sent_day,observed_at,valid_until)
          values($1,$2,true,100000,100000000,10,10,100,100,100000,100000000,0,clock_timestamp(),clock_timestamp()+interval '14 minutes')`,
          [account, region],
        );
        owned.push([account, region]);
      }
    },
    async cleanup() {
      for (const scope of owned) {
        await pool.query("delete from private.email_capacity_admissions where account_id=$1 and region=$2", scope);
        await pool.query("delete from private.email_capacity_limits where account_id=$1 and region=$2", scope);
      }
    },
  };
}
