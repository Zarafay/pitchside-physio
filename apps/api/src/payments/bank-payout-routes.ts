import { z } from "zod";
import type { Express } from "express";
import { financeStaff, user, type User } from "../auth.ts";
import { one, transaction, ensure } from "../db.ts";
import { readAdminPage } from "../admin-page.ts";
import { bankPayoutProjection } from "./bank-payouts.ts";
import { recoveryAdmin } from "./connect-operations.ts";
import { audit } from "../events.ts";
export async function retryBankPayoutScan(id: string, u: User, input: unknown) {
  const v = z
    .object({ expected_revision: z.string().regex(/^[1-9][0-9]{0,18}$/) })
    .strict()
    .parse(input);
  return transaction(async (db) => {
    await recoveryAdmin(db, u);
    const s = await one(
      db,
      "select *,lease_until>clock_timestamp() leased from private.bank_payout_scans where id=$1 for update",
      [id],
    );
    ensure(s, 404, "Payout discovery not found.");
    await recoveryAdmin(db, u, true);
    ensure(
      String(s.revision) === v.expected_revision,
      409,
      "Discovery changed. Reload before retrying.",
    );
    ensure(
      !s.leased && s.attempts >= 6 && s.retry_count < 3,
      409,
      "Only an exhausted discovery can be restarted, up to three times.",
    );
    await db.query(
      `update private.bank_payout_scans set revision=revision+1,in_progress=false,cursor=null,cursor_created=null,pages=0,discovered=0,
      attempts=0,retry_count=retry_count+1,error_code=null,claim_token=null,lease_until=null,next_attempt_at=clock_timestamp() where id=$1`,
      [id],
    );
    await audit(db, u.id, "bank_payout.discovery_restarted", id, {
      revision: v.expected_revision,
    });
    return {
      queued: true,
      message:
        "Discovery restarted. Existing payouts stay unchanged; no money was moved.",
    };
  });
}
export const bankPayoutQueueSQL = `select ${bankPayoutProjection},p.full_name,b.created_at queue_time,concat(b.id,' ',p.full_name,' ',b.status) search_text
 from private.bank_payouts b join private.connect_accounts a on a.id=b.connect_id join public.profiles p on p.id=a.user_id`;
export async function readOwnBankPayouts(u: User, input: unknown) {
  return transaction(async (db) => {
    await db.query(
      "set transaction isolation level repeatable read, read only",
    );
    ensure(
      await one(
        db,
        "select id from public.profiles where id=$1 and is_practitioner and account_state='active' and verification_status<>'suspended'",
        [u.id],
      ),
      403,
      "An active practitioner account is required.",
    );
    return readAdminPage(
      db,
      {
        sql: `select ${bankPayoutProjection},b.created_at queue_time,'' search_text from private.bank_payouts b join private.connect_accounts a on a.id=b.connect_id where a.user_id=$3`,
        parameters: [u.id],
        newest: true,
      },
      [["all", "All payouts"]],
      ["own-bank-payouts", u.id],
      input,
    );
  });
}
export async function retryBankPayout(id: string, u: User, input: unknown) {
  const v = z
    .object({
      expected_revision: z.number().int().positive(),
      expected_generation: z.string().regex(/^[1-9][0-9]{0,18}$/),
    })
    .strict()
    .parse(input);
  return transaction(async (db) => {
    await recoveryAdmin(db, u);
    const b = await one(
      db,
      "select *,sync_lease_until>clock_timestamp() leased from private.bank_payouts where id=$1 for update",
      [id],
    );
    ensure(b, 404, "Payout not found.");
    await recoveryAdmin(db, u, true);
    ensure(
      b.revision === v.expected_revision &&
        String(b.generation) === v.expected_generation,
      409,
      "Payout changed. Reload before retrying.",
    );
    ensure(
      !b.leased && b.sync_error && b.sync_attempts >= 6 && b.retry_count < 3,
      409,
      "Only an exhausted provider status check can be retried, up to three times.",
    );
    await db.query(
      "update private.bank_payouts set generation=generation+1,sync_attempts=0,retry_count=retry_count+1,sync_error=null,sync_token=null,sync_lease_until=null,next_sync_at=clock_timestamp() where id=$1",
      [id],
    );
    await audit(db, u.id, "bank_payout.refresh_retried", id, {
      revision: v.expected_revision,
      generation: v.expected_generation,
    });
    return {
      queued: true,
      message: "Status refresh queued. No payout was created or resent.",
    };
  });
}
export function bankPayoutRoutes(app: Express) {
  app.post("/api/v1/admin/bank-payout-scans/:id/retry", async (req, res) =>
    res.json(
      await retryBankPayoutScan(
        z.uuid().parse(req.params.id),
        { ...financeStaff(req), auth_session_id: req.authSessionId },
        req.body,
      ),
    ),
  );
  app.get("/api/v1/bank-payouts", async (req, res) =>
    res.json(await readOwnBankPayouts(user(req), req.query)),
  );
  app.post("/api/v1/admin/bank-payouts/:id/retry", async (req, res) =>
    res.json(
      await retryBankPayout(
        z.uuid().parse(req.params.id),
        { ...financeStaff(req), auth_session_id: req.authSessionId },
        req.body,
      ),
    ),
  );
}
