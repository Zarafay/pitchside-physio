import { z } from "zod";
import type { DB } from "./db.ts";
import { one } from "./db.ts";
import type { EmailAttempt } from "./email-transport.ts";

const resultSchema = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("allowed"),
    admitted_at: z.iso.datetime({ offset: true }),
  }),
  z.object({
    outcome: z.literal("deferred"),
    reason: z.enum(["quota_unavailable", "rate", "daily"]),
    retry_at: z.iso.datetime({ offset: true }),
  }),
  z.object({ outcome: z.enum(["invalid", "already_started"]) }),
]);
export type EmailCapacityDecision = z.infer<typeof resultSchema>;

/** Call inside the same transaction as the irreversible send-boundary write.
 * A committed allowed result must never be reused to authorize a second send.
 * No caller-supplied class, provider account or configuration set is trusted.
 * SES notification dispatch uses this boundary; Auth has its own atomic group boundary.
 */
export async function reserveNotificationEmailCapacity(
  db: DB,
  attempt: EmailAttempt,
): Promise<EmailCapacityDecision> {
  z.uuid().parse(attempt.deliveryId);
  z.uuid().parse(attempt.claimToken);
  const row = await one(
    db,
    "select private.reserve_notification_email_capacity($1,$2) result",
    [attempt.deliveryId, attempt.claimToken],
  );
  return resultSchema.parse(row?.result);
}
