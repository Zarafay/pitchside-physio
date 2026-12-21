import { randomUUID } from "node:crypto";
import { pool, rows } from "../../apps/api/src/db.ts";
import { cleanupRefundFixture, type RefundFixture } from "./refund-fixture.ts";
import type { ConnectProvider } from "../../apps/api/src/payments/connect-provider.ts";
export const destinationPlatform = "acct_destination_test";
export class DestinationProvider implements ConnectProvider {
  platformId = destinationPlatform;
  accountId = "acct_dest_" + randomUUID().replaceAll("-", "");
  localId = "";
  banks: any[] = [];
  cards: any[] = [];
  pageSize = 100;
  calls: any[] = [];
  async verifyPlatform() {}
  async createAccount(id: string) {
    this.localId = id;
    return this.retrieveAccount(this.accountId);
  }
  async retrieveAccount(id: string) {
    return {
      id,
      object: "account",
      type: "express",
      country: "IE",
      metadata: { pitchside_connect_id: this.localId },
      details_submitted: true,
      payouts_enabled: true,
      capabilities: { transfers: "active" },
      requirements: {
        currently_due: [],
        past_due: [],
        pending_verification: [],
        disabled_reason: null,
      },
      external_accounts: {
        data: [{ account_number: "IGNORE_EMBEDDED_BANK_DATA" }],
        has_more: true,
      },
    };
  }
  async createLink() {
    return {
      url: "https://connect.stripe.com/setup/offline",
      expires_at: Math.floor(Date.now() / 1000) + 300,
    };
  }
  async listExternalAccounts(
    id: string,
    object: "bank_account" | "card",
    after?: string,
  ): Promise<any> {
    this.calls.push({ id, object, after });
    const all = object === "bank_account" ? this.banks : this.cards;
    const start = after ? all.findIndex((d) => d.id === after) + 1 : 0;
    return {
      object: "list",
      has_more: start + this.pageSize < all.length,
      data: all.slice(start, start + this.pageSize),
    };
  }
  bank(id = "ba_first", patch: any = {}) {
    return {
      id,
      object: "bank_account",
      account: this.accountId,
      currency: "eur",
      default_for_currency: true,
      fingerprint: "PRIVATE_BANK_FINGERPRINT",
      account_holder_name: "PRIVATE_HOLDER",
      account_number: "PRIVATE_ACCOUNT_NUMBER",
      routing_number: "PRIVATE_ROUTING",
      last4: "9876",
      ...patch,
    };
  }
}
export async function clearDestinationRecords(
  f: RefundFixture,
  resources: string[],
) {
  for (const table of ["connect_destination_changes", "connect_transitions"]) {
    const deleted = await rows(
      pool,
      `delete from private.${table} where connect_id in(select id from private.connect_accounts where user_id=$1) returning id`,
      [f.people.practitioner.id],
    );
    resources.push(...deleted.map((r) => r.id));
  }
  await pool.query(
    "delete from private.connect_destination_snapshots where connect_id in(select id from private.connect_accounts where user_id=$1)",
    [f.people.practitioner.id],
  );
  const removed = await rows(
    pool,
    "delete from private.connect_accounts where user_id=$1 returning id",
    [f.people.practitioner.id],
  );
  resources.push(...removed.map((r) => r.id));
}
export async function cleanupDestinationFixture(
  f: RefundFixture,
  resources: string[],
  eventIds: string[] = [],
) {
  await clearDestinationRecords(f, resources);
  await pool.query(
    "delete from private.connect_webhooks where id=any($1::text[])",
    [eventIds],
  );
  await cleanupRefundFixture(f, { resources });
}
