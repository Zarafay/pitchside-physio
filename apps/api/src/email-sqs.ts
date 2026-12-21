import {
  emailQueueSource,
  type EmailQueueConfiguration,
} from "./email-queue-source.ts";
import {
  claimEmailPublication,
  startEmailPublication,
  finishEmailPublication,
  emailPublicationBody,
  consumeEmailPublication,
} from "./email-queue.ts";
import { createWorkSqs, type OfflineQueueSDK } from "./work-sqs.ts";
import { createSesEmailTransport } from "./ses-email.ts";
export function createEmailSqs(
  configuration: EmailQueueConfiguration,
  role: "publisher" | "consumer",
  offline?: OfflineQueueSDK,
) {
  const source = emailQueueSource(configuration);
  const transport =
    role === "consumer"
      ? createSesEmailTransport(
          {
            region: source.region,
            accountId: source.accountId,
            configurationSet: source.configurationSet,
          },
          offline,
        )
      : null;
  const queue = createWorkSqs(
    source,
    role,
    {
      claim: (id) => claimEmailPublication(source, id),
      start: (c) => startEmailPublication(source, c),
      body: emailPublicationBody,
      finish: (c, id) => finishEmailPublication(source, c, id),
      consume: (body) => {
        if (!transport) throw Error("Consumer role required");
        return consumeEmailPublication(source, body, transport);
      },
    },
    offline,
    "email_queue",
  );
  return {
    ...queue,
    close() {
      queue.close();
      transport?.close();
    },
  };
}
