import { SQSClient, GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import type { OfflineQueueSDK } from "./work-sqs.ts";
import {
  pushFeedbackSource,
  matchesPushFeedbackPolicy,
  type PushFeedbackConfiguration,
} from "./push-feedback-source.ts";

/** Internal adapters only. No public webhook or local cloud activation. */
export function createPushFeedbackQueue(
  configuration: PushFeedbackConfiguration,
  offline?: OfflineQueueSDK,
) {
  if (process.env.APP_ENV === "local" && !offline)
    throw Error("Local push feedback requires intercepted SDK transport");
  const source = pushFeedbackSource(configuration),
    options = {
      region: source.push.region,
      maxAttempts: 1,
      ignoreConfiguredEndpointUrls: true,
      requestHandler: offline?.requestHandler ?? {
        connectionTimeout: 3000,
        requestTimeout: 25000,
      },
      ...(offline ? { credentials: offline.credentials } : {}),
    };
  const sqs = new SQSClient(options),
    sts = new STSClient(options);
  async function verify(role: "forwarder" | "consumer") {
    const opts = { abortSignal: AbortSignal.timeout(10000) };
    const c = await sts.send(new GetCallerIdentityCommand({}), opts);
    const expected =
      role === "forwarder" ? source.forwarderRoleName : source.consumerRoleName;
    if (
      c.Account !== source.push.accountId ||
      !c.Arn?.startsWith(
        `arn:aws:sts::${source.push.accountId}:assumed-role/${expected}/`,
      ) ||
      !c.Arn.split("/")[2]
    )
      throw Error("Push feedback identity mismatch");
    const q = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: source.queueUrl,
        AttributeNames: [
          "QueueArn",
          "Policy",
          "SqsManagedSseEnabled",
          "RedrivePolicy",
          "VisibilityTimeout",
          "FifoQueue",
        ],
      }),
      opts,
    );
    let redrive: any;
    try {
      redrive = JSON.parse(q.Attributes?.RedrivePolicy || "null");
    } catch {
      throw Error("Push feedback redrive mismatch");
    }
    if (
      q.Attributes?.QueueArn !== source.queueArn ||
      q.Attributes.SqsManagedSseEnabled !== "true" ||
      q.Attributes.FifoQueue === "true" ||
      Number(q.Attributes.VisibilityTimeout) !== 60 ||
      redrive?.deadLetterTargetArn !== source.deadLetterArn ||
      Number(redrive?.maxReceiveCount) !== 6 ||
      !matchesPushFeedbackPolicy(q.Attributes.Policy, source)
    )
      throw Error("Push feedback queue policy mismatch");
  }
  return {
    source,
    sqs,
    verify,
    close() {
      sqs.destroy();
      sts.destroy();
    },
  };
}
