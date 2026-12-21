import { z } from "zod";
import {
  adminHistoryDefinitions,
  adminHistorySections,
  type AdminHistorySection,
} from "@pitchside/contracts/admin-history";
import {
  adminPageQuery,
  readAdminPage,
  type AdminPageSource,
} from "./admin-page.ts";
import { one, rows, ensure, transaction, type DB } from "./db.ts";

// $1/$2 are reserved for literal search by the shared page reader; $3 binds
// the account in every source. Account identity never enters an SQL string.
const sources: Record<AdminHistorySection, AdminPageSource> = {
  jobs: {
    sql: `select id,title,status,cover_type,removed_at,created_at,
      created_at queue_time,concat(title,' ',id) search_text from public.jobs where owner_id=$3::uuid`,
    filters: {
      active: "status in('open','reserved') and removed_at is null",
      closed: "status in('closed','expired') and removed_at is null",
      removed: "removed_at is not null",
    },
  },
  bookings: {
    sql: `select b.id,j.title,b.status,b.payment_status,b.payout_status,b.created_at,
      b.requester_id=$3::uuid is_requester,b.practitioner_id=$3::uuid is_practitioner,b.payer_id=$3::uuid is_payer,
      b.created_at queue_time,concat(j.title,' ',b.id) search_text
      from public.bookings b join public.jobs j on j.id=b.job_id
      where b.requester_id=$3::uuid or b.practitioner_id=$3::uuid or b.payer_id=$3::uuid`,
    filters: {
      requester: "is_requester",
      practitioner: "is_practitioner",
      payer: "is_payer",
    },
  },
  credentials: {
    sql: `select id,kind,label,status review_status,
      case when status='approved' and expires_at<(now() at time zone 'Europe/Dublin')::date then 'expired' else status end status,
      expires_at,created_at,reviewed_at,
      created_at queue_time,concat(label,' ',kind,' ',id) search_text from public.credentials where user_id=$3::uuid`,
    filters: {
      pending: "status='pending'",
      approved: "status='approved'",
      rejected: "status='rejected'",
      expired: "status='expired'",
    },
  },
};
const query = adminPageQuery.extend({
  section: z
    .enum(
      adminHistorySections as [AdminHistorySection, ...AdminHistorySection[]],
    )
    .default("jobs"),
});
// Internal query composition: callers own the transaction. The HTTP wrapper
// below always establishes a read-only repeatable-read snapshot.
export async function readAdminHistorySnapshot(
  db: DB,
  id: string,
  input: unknown,
) {
  const { section, ...pageQuery } = query.parse(input);
  ensure(
    await one(db, "select 1 from public.profiles where id=$1", [id]),
    404,
    "Account not found.",
  );
  const counts = await one(
    db,
    `select
      (select count(*)::int from public.jobs where owner_id=$1) jobs,
      (select count(*)::int from public.bookings where requester_id=$1 or practitioner_id=$1 or payer_id=$1) bookings,
      (select count(*)::int from public.credentials where user_id=$1) credentials`,
    [id],
  );
  const organisations = await rows(
    db,
    "select o.id,o.name,m.role from public.memberships m join public.organisations o on o.id=m.organisation_id where m.user_id=$1 order by o.name,o.id",
    [id],
  );
  const page = await readAdminPage(
    db,
    { ...sources[section], newest: true, parameters: [id] },
    adminHistoryDefinitions[section].filters,
    ["account_history", id, section],
    pageQuery,
  );
  return { ...page, account_id: id, section, counts, organisations };
}
export async function readAdminHistory(id: string, input: unknown) {
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    return readAdminHistorySnapshot(db, id, input);
  });
}
