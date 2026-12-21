import { pool } from "../../apps/api/src/db.ts";
import {
  claimBankPayoutScan,
  scanBankPayoutPage,
} from "../../apps/api/src/payments/bank-payout-discovery.ts";
const [platform, id, account] = process.argv.slice(2);
try {
  const claim = await claimBankPayoutScan(platform, id);
  if (!claim) throw Error("Missing restricted claim");
  const ok = await scanBankPayoutPage(claim, {
    platformId: platform,
    async verifyPlatform() {},
    async verifyAccount(_id, acc) {
      if (acc !== account) throw Error("Wrong account");
    },
    async listPayouts() {
      return {
        object: "list",
        has_more: false,
        data: [
          {
            id: "po_restricted_discovery",
            object: "payout",
            livemode: false,
            created: 1796000000,
          },
        ],
      };
    },
    async retrievePayout() {
      throw Error("Discovery must not apply payout status");
    },
  });
  if (!ok) throw Error("Restricted discovery failed");
  console.log("restricted discovery committed");
} finally {
  await pool.end();
}
