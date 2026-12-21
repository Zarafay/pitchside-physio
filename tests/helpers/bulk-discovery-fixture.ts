import { randomUUID } from "node:crypto";
import { pool, transaction } from "../../apps/api/src/db.ts";
import { provisionalPolicy } from "../../packages/contracts/src/policies.ts";
export function bulkDiscoveryFixture(count = 5000) {
  const tag = randomUUID(),
    prefix = randomUUID().slice(0, 24),
    county = "Load " + tag;
  const people = Array.from(
    { length: count },
    (_, i) => prefix + (i + 1).toString(16).padStart(12, "0"),
  );
  return {
    people,
    county,
    async create() {
      await transaction(async (db) => {
        await db.query(
          "insert into auth.users(id,email) select id,'load-'||$2||'-'||id::text||'@example.test' from unnest($1::uuid[]) id",
          [people, tag],
        );
        await db.query(
          "insert into public.profiles(id,email,full_name,profession,is_practitioner,verification_status,sports,preferred_counties) select id,email,'Synthetic load practitioner','Physiotherapist',true,'verified',array['Other'],array[$2] from auth.users where id=any($1::uuid[])",
          [people, county],
        );
        await db.query(
          "insert into public.credentials(user_id,kind,label,status) select p.id,k.kind,'Synthetic load evidence','approved' from unnest($1::uuid[]) p(id) cross join unnest($2::text[]) k(kind)",
          [people, provisionalPolicy.requiredCredentialKinds],
        );
      });
    },
    async cleanup() {
      // The owning publisher fixture must remove its events/notifications first.
      // Never delete foreign events merely because one synthetic user was addressed.
      await transaction(async (db) => {
        await db.query(
          "select id from private.outbox where actor_id=any($1::uuid[]) or resource_id=any($1::uuid[]) or recipient_ids && $1::uuid[] order by id for update",
          [people],
        );
        await db.query(
          "select id from public.profiles where id=any($1::uuid[]) order by id for update",
          [people],
        );
        await db.query(
          "delete from private.deliveries where notification_id in(select id from public.notifications where user_id=any($1::uuid[]))",
          [people],
        );
        await db.query(
          "delete from public.notifications where user_id=any($1::uuid[])",
          [people],
        );
        await db.query(
          "delete from private.outbox where actor_id=any($1::uuid[]) or resource_id=any($1::uuid[])",
          [people],
        );
        await db.query(
          "delete from private.audit where actor_id=any($1::uuid[]) or resource_id=any($1::uuid[])",
          [people],
        );
        await db.query(
          "delete from public.credentials where user_id=any($1::uuid[])",
          [people],
        );
        await db.query("delete from public.profiles where id=any($1::uuid[])", [
          people,
        ]);
        await db.query(
          "delete from auth.users where id=any($1::uuid[]) and email like $2",
          [people, "load-" + tag + "-%@example.test"],
        );
      });
    },
  };
}
