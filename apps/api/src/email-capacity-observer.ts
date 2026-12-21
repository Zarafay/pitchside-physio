import {
  SESv2Client,
  GetAccountCommand,
  type SESv2ClientConfig,
} from "@aws-sdk/client-sesv2";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import { z } from "zod";
import { one, transaction } from "./db.ts";
import { createWorkerSupervisor } from "./worker-supervisor.ts";

export const emailCapacitySource = z
  .object({
    accountId: z.string().regex(/^\d{12}$/),
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
    observerRole: z.string().regex(/^[A-Za-z0-9+=,.@_-]{1,64}$/),
  })
  .strict();
export type EmailCapacitySource = z.infer<typeof emailCapacitySource>;
type OfflineSDK = {
  requestHandler: NonNullable<SESv2ClientConfig["requestHandler"]>;
  credentials: { accessKeyId: string; secretAccessKey: string };
};
const quota = z.object({
  SendingEnabled: z.boolean(),
  ProductionAccessEnabled: z.boolean(),
  EnforcementStatus: z.enum(["HEALTHY", "PROBATION", "SHUTDOWN"]),
  SendQuota: z.object({
    MaxSendRate: z.number().nonnegative(),
    Max24HourSend: z.number().refine((v) => v === -1 || v >= 0),
    SentLast24Hours: z.number().nonnegative(),
  }),
});
type Outcome =
  | "ok"
  | "identity_mismatch"
  | "unavailable"
  | "invalid_response"
  | "sending_disabled"
  | "sandbox";
const claimSchema = z.object({
  claim_token: z.uuid(),
  revision: z.number().int().positive(),
  started_at: z.iso.datetime({ offset: true }),
});
async function bounded<T>(run: Parameters<typeof transaction<T>>[0]) {
  return transaction(async (db) => {
    await db.query("set local lock_timeout='1s'");
    await db.query("set local statement_timeout='3s'");
    return run(db);
  });
}
/** Internal trusted worker only. No HTTP route accepts scope, quota or SDK input.
 * Local construction requires intercepted HTTP; no cloud read or mail is sent.
 */
export function createEmailCapacityObserver(
  configuration: EmailCapacitySource,
  offline?: OfflineSDK,
) {
  const source = Object.freeze(emailCapacitySource.parse(configuration));
  if (process.env.APP_ENV === "local" && !offline)
    throw Error("Local quota observer requires intercepted SDK transport");
  const options = {
    region: source.region,
    maxAttempts: 1,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: offline?.requestHandler ?? {
      connectionTimeout: 3000,
      requestTimeout: 8000,
    },
    ...(offline ? { credentials: offline.credentials } : {}),
  };
  const sts = new STSClient(options),
    ses = new SESv2Client(options);
  return {
    source,
    close() {
      sts.destroy();
      ses.destroy();
    },
    async refresh(): Promise<"refreshed" | "unavailable" | "idle" | "stale"> {
      const row = await bounded((db) =>
        one(
          db,
          "select private.claim_email_capacity_observation($1,$2,$3) claim",
          [source.accountId, source.region, source.observerRole],
        ),
      );
      if (!row?.claim) return "idle";
      const claim = claimSchema.parse(row.claim);
      let outcome: Outcome = "unavailable",
        values: [number | null, number | null, number | null] = [
          null,
          null,
          null,
        ];
      try {
        const caller = await sts.send(new GetCallerIdentityCommand({}), {
          abortSignal: AbortSignal.timeout(8000),
        });
        const prefix = `arn:aws:sts::${source.accountId}:assumed-role/${source.observerRole}/`;
        if (
          caller.Account !== source.accountId ||
          !caller.Arn?.startsWith(prefix) ||
          !/^[A-Za-z0-9+=,.@_-]{2,64}$/.test(caller.Arn.slice(prefix.length))
        ) {
          outcome = "identity_mismatch";
        } else {
          const response = await ses.send(new GetAccountCommand({}), {
            abortSignal: AbortSignal.timeout(8000),
          });
          const parsed = quota.safeParse(response);
          if (!parsed.success) outcome = "invalid_response";
          else {
            const q = parsed.data;
            // AWS represents unlimited daily quota as -1. Our explicit policy
            // still caps it. Round allowances down and provider usage up.
            values = [
              Math.min(1000000, Math.floor(q.SendQuota.MaxSendRate)),
              q.SendQuota.Max24HourSend === -1
                ? 1000000000
                : Math.min(1000000000, Math.floor(q.SendQuota.Max24HourSend)),
              Math.min(1000000000, Math.ceil(q.SendQuota.SentLast24Hours)),
            ];
            outcome =
              !q.SendingEnabled || q.EnforcementStatus === "SHUTDOWN"
                ? "sending_disabled"
                : !q.ProductionAccessEnabled
                  ? "sandbox"
                  : "ok";
          }
        }
      } catch {
        /* Fixed outcome only; never log/store provider error payloads. */
      }
      const applied = await bounded((db) =>
        one(
          db,
          "select private.finish_email_capacity_observation($1,$2,$3,$4,$5,$6,$7,$8,$9) applied",
          [
            source.accountId,
            source.region,
            source.observerRole,
            claim.claim_token,
            claim.revision,
            outcome,
            ...values,
          ],
        ),
      );
      return !applied?.applied
        ? "stale"
        : outcome === "ok"
          ? "refreshed"
          : "unavailable";
    },
  };
}

/** Independent supervised process, sharing one durable account/region lease.
 * DB policy controls polling/validity; this timer only checks for due work.
 */
export function createEmailCapacityRuntime(
  configuration: EmailCapacitySource,
  offline?: OfflineSDK,
) {
  const observer = createEmailCapacityObserver(configuration, offline);
  const supervisor = createWorkerSupervisor([
    {
      name: "email-capacity-observer",
      intervalMs: 1000,
      run: async () => {
        const result = await observer.refresh();
        if (result === "unavailable")
          throw Error("Email capacity observation unavailable");
      },
    },
  ]);
  let stopping: Promise<void> | undefined;
  return {
    start: supervisor.start,
    runOnce: supervisor.runOnce,
    snapshot: supervisor.snapshot,
    stop: () => (stopping ??= supervisor.stop().then(() => observer.close())),
  };
}
