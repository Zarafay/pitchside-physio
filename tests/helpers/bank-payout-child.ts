import { pool } from "../../apps/api/src/db.ts";
import {
  claimBankPayout,
  syncBankPayout,
} from "../../apps/api/src/payments/bank-payouts.ts";
const [connectId, accountId, payoutId, id, platformId, amount = "16000"] =
  process.argv.slice(2);
try {
  const claim = await claimBankPayout(platformId, id);
  if (!claim) throw Error("No runtime payout claim");
  const result = await syncBankPayout(claim, {
    platformId,
    async verifyPlatform() {},
    async verifyAccount(local, account) {
      if (local !== connectId || account !== accountId)
        throw Error("Wrong runtime binding");
    },
    async retrievePayout(account, payout) {
      if (account !== accountId || payout !== payoutId)
        throw Error("Wrong runtime request");
      return {
        id: payoutId,
        object: "payout",
        livemode: false,
        amount: Number(amount),
        currency: "eur",
        created: 1796000000,
        arrival_date: 1797000000,
        status: "paid",
        method: "standard",
        type: "bank_account",
        automatic: true,
      };
    },
  });
  if (!result) throw Error("Runtime observation not committed");
  console.log("restricted payout observation committed");
} finally {
  await pool.end();
}
