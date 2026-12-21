import { one, type DB } from "../db.ts";
import { admins, emit, audit } from "../events.ts";
import { readAdminPage } from "../admin-page.ts";

export const balanceEvents = new Set([
  "chargeback.funds_withdrawn",
  "chargeback.funds_reinstated",
]);
const fields = [
  "dispute_id",
  "amount",
  "fee",
  "net",
  "currency",
  "provider_created",
  "reporting_category",
] as const;
// The booking/dispute locks are already owned by the caller. Validate the entire
// snapshot before writing, then roll back the entire batch if an ID conflicts.
export async function recordDisputeBalances(
  db: DB,
  e: any,
  dispute: any,
): Promise<string | null> {
  const input = e.payload.balance_transactions;
  const fundsEvent =
    e.event_type === "charge.dispute.funds_withdrawn" ||
    e.event_type === "charge.dispute.funds_reinstated";
  async function review(reason: string) {
    await db.query(
      "update private.provider_disputes set balance_review_reason=coalesce(balance_review_reason,$2) where id=$1",
      [dispute.id, reason],
    );
    return reason;
  }
  // Earlier projection versions did not retain this field. Absence is not proof
  // that no movement occurred; the admin view explicitly says so.
  if (input === undefined && !fundsEvent) return null;
  if (
    !Array.isArray(input) ||
    input.length > 50 ||
    (fundsEvent && !input.length)
  )
    return review("missing_or_invalid_balance_snapshot");
  const ids = new Set<string>();
  for (const x of input) {
    if (
      !x ||
      typeof x.id !== "string" ||
      typeof x.currency !== "string" ||
      !/^txn_[A-Za-z0-9_]+$/.test(x.id || "") ||
      ids.has(x.id) ||
      x.object !== "balance_transaction" ||
      x.source !== dispute.id ||
      x.type !== "adjustment" ||
      !/^[a-z]{3}$/.test(x.currency || "") ||
      !["pending", "available"].includes(x.status) ||
      ![x.amount, x.fee, x.net, x.created].every(Number.isSafeInteger) ||
      BigInt(x.net) !== BigInt(x.amount) - BigInt(x.fee) ||
      x.created <= 0 ||
      x.created > 253402300799 ||
      !(
        (x.reporting_category === "dispute" && x.amount < 0) ||
        (x.reporting_category === "dispute_reversal" && x.amount > 0)
      )
    )
      return review("invalid_balance_transaction");
    ids.add(x.id);
  }
  const expected = e.event_type.endsWith("funds_withdrawn")
    ? "dispute"
    : "dispute_reversal";
  if (fundsEvent && !input.some((x: any) => x.reporting_category === expected))
    return review("balance_event_direction_mismatch");
  await db.query("savepoint balance_batch");
  const added: any[] = [];
  // Stable global-ID order also avoids lock inversion between different cases.
  for (const x of [...input].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )) {
    const values = {
      dispute_id: dispute.id,
      amount: x.amount,
      fee: x.fee,
      net: x.net,
      currency: x.currency,
      provider_created: x.created,
      reporting_category: x.reporting_category,
    };
    const row = await one(
      db,
      `insert into private.provider_balance_entries(id,dispute_id,amount,fee,net,currency,provider_created,reporting_category,observed_status,source_event_id)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict(id) do nothing returning *`,
      [x.id, ...fields.map((k) => values[k]), x.status, e.id],
    );
    if (row) added.push(row);
    else {
      const old = await one(
        db,
        "select * from private.provider_balance_entries where id=$1",
        [x.id],
      );
      // Availability may change; only immutable financial facts are compared.
      if (!old || fields.some((k) => String(old[k]) !== String(values[k]))) {
        await db.query("rollback to savepoint balance_batch");
        await db.query("release savepoint balance_batch");
        return review("balance_transaction_conflict");
      }
    }
  }
  await db.query("release savepoint balance_batch");
  for (const row of added) {
    const type =
      row.reporting_category === "dispute"
        ? "chargeback.funds_withdrawn"
        : "chargeback.funds_reinstated";
    await emit(
      db,
      type,
      "operations",
      dispute.case_id,
      null,
      await admins(db, "finance"),
      { dispute_id: dispute.id, balance_entry_id: row.id },
    );
    await audit(db, null, type, dispute.case_id, {
      dispute_id: dispute.id,
      balance_entry_id: row.id,
    });
  }
  if (input.some((x: any) => x.currency !== dispute.currency))
    return review("balance_currency_conversion_requires_review");
  return null;
}

export async function balanceContext(db: DB, e: any, userId: string) {
  if (!e.recipient_ids.includes(userId) || !balanceEvents.has(e.event_type))
    return null;
  const row = await one(
    db,
    `select b.reporting_category,d.case_id from private.provider_balance_entries b
    join private.provider_disputes d on d.id=b.dispute_id
    where b.id=$1 and b.dispute_id=$2 and d.case_id=$3 and exists(select 1 from public.profiles where id=$4 and private.has_staff_permission(id,'finance'))`,
    [
      e.metadata?.balance_entry_id || null,
      e.metadata?.dispute_id || null,
      e.resource_id,
      userId,
    ],
  );
  if (
    !row ||
    (row.reporting_category === "dispute") !==
      (e.event_type === "chargeback.funds_withdrawn")
  )
    return null;
  return {
    href: `/admin?tab=cases&q=${row.case_id}`,
    body: `A provider dispute ${row.reporting_category === "dispute" ? "withdrawal" : "reinstatement"} was recorded. Review the private case balance journal, including any fees and later movements. This historical entry does not authorise a refund or practitioner payout.`,
  };
}

export async function readProviderBalances(
  db: DB,
  caseId: string,
  query: unknown,
) {
  const dispute = await one(
    db,
    "select id,balance_review_reason from private.provider_disputes where case_id=$1",
    [caseId],
  );
  if (!dispute) return null;
  const page = await readAdminPage(
    db,
    {
      sql: `select id,amount::text,fee::text,net::text,currency,reporting_category,observed_status,provider_created::text,recorded_at,to_timestamp(provider_created) queue_time,concat(id,' ',currency,' ',reporting_category) search_text from private.provider_balance_entries where dispute_id=$3`,
      parameters: [dispute.id],
      textId: true,
      newest: true,
    },
    [["all", "All movements"]],
    ["provider-balances", caseId],
    query,
  );
  const totals = (
    await db.query(
      `select currency,count(*)::int entries,sum(amount)::text amount,sum(fee)::text fee,sum(net)::text net from private.provider_balance_entries where dispute_id=$1 group by currency order by currency`,
      [dispute.id],
    )
  ).rows;
  return { ...page, totals, review_reason: dispute.balance_review_reason };
}
