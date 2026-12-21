import {
  outboxQueueSource,
  type OutboxQueueConfiguration,
} from "./outbox-queue-source.ts";
import {
  claimOutboxPublication,
  startOutboxPublication,
  finishOutboxPublication,
  publicationBody,
  consumeOutboxPublication,
} from "./outbox-queue.ts";
import { createWorkSqs, type OfflineQueueSDK } from "./work-sqs.ts";
import {
  emailQueueSource,
  type EmailQueueConfiguration,
} from "./email-queue-source.ts";
export function createOutboxSqs(
  configuration: OutboxQueueConfiguration,
  role: "publisher" | "consumer",
  offline?: OfflineQueueSDK,
  emailConfiguration?: EmailQueueConfiguration,
) {
  const source = outboxQueueSource(configuration);
  const email = emailConfiguration
    ? emailQueueSource(emailConfiguration)
    : undefined;
  if (
    email &&
    (role !== "consumer" ||
      email.accountId !== source.accountId ||
      email.region !== source.region ||
      email.workClass !== source.workClass ||
      [source.queueArn, source.deadLetterArn].includes(email.queueArn) ||
      email.deadLetterArn === source.queueArn)
  )
    throw Error("Invalid downstream email queue binding");
  return createWorkSqs(
    source,
    role,
    {
      claim: (id) => claimOutboxPublication(source, id),
      start: (c) => startOutboxPublication(source, c),
      body: publicationBody,
      finish: (c, id) => finishOutboxPublication(source, c, id),
      consume: (body) => consumeOutboxPublication(source, body, email),
    },
    offline,
    "notification_queue",
  );
}
