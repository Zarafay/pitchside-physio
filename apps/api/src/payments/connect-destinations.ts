import { createHash } from "node:crypto";
import { z } from "zod";
import { ensure } from "../db.ts";
import type { ConnectProvider } from "./connect-provider.ts";

const pageSchema = z.object({
  object: z.literal("list"),
  has_more: z.boolean(),
  data: z.array(z.unknown()).max(100),
});
const destination = z.object({
  id: z.string().regex(/^(ba|card)_[A-Za-z0-9_]+$/),
  object: z.enum(["bank_account", "card"]),
  account: z.string().optional(),
  currency: z
    .string()
    .regex(/^[a-z]{3}$/)
    .nullable()
    .optional(),
  default_for_currency: z.boolean().optional(),
  fingerprint: z.string().min(1).max(200).nullable().optional(),
  exp_month: z.number().int().min(1).max(12).optional(),
  exp_year: z.number().int().min(2000).max(9999).optional(),
});

// Never use the account object's embedded external_accounts list: it can be
// truncated. Raw bank/card/holder details remain transient and are not logged.
async function completeSnapshot(provider: ConnectProvider, account: string) {
  const items: unknown[][] = [],
    seen = new Set<string>();
  for (const object of ["bank_account", "card"] as const) {
    let after: string | undefined;
    for (let page = 0; page < 5; page++) {
      const result = pageSchema.parse(
        await provider.listExternalAccounts(account, object, after),
      );
      for (const raw of result.data) {
        const d = destination.parse(raw);
        ensure(
          d.object === object &&
            (d.account === undefined || d.account === account) &&
            d.id.startsWith(object === "bank_account" ? "ba_" : "card_") &&
            (object !== "bank_account" || !!d.currency) &&
            !seen.has(d.id),
          409,
          "Invalid payout destination snapshot.",
        );
        seen.add(d.id);
        items.push([
          d.id,
          d.object,
          d.currency || null,
          d.default_for_currency ?? false,
          d.fingerprint || null,
          d.exp_month ?? null,
          d.exp_year ?? null,
        ]);
        after = d.id;
      }
      if (!result.has_more) break;
      ensure(
        result.data.length > 0 && page < 4,
        409,
        "Payout destination list is incomplete.",
      );
    }
  }
  items.sort((a, b) => String(a[0]).localeCompare(String(b[0]), "en"));
  return {
    digest: createHash("sha256").update(JSON.stringify(items)).digest("hex"),
    count: items.length,
  };
}

export async function stableConnectDestinations(
  provider: ConnectProvider,
  account: string,
) {
  const first = await completeSnapshot(provider, account);
  const second = await completeSnapshot(provider, account);
  ensure(
    first.digest === second.digest && first.count === second.count,
    409,
    "Payout destinations changed during verification.",
  );
  return second;
}
