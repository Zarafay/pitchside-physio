import {
  outboxQueueSource,
  type OutboxQueueConfiguration,
} from "./outbox-queue-source.ts";
import {
  emailQueueSource,
  type EmailQueueConfiguration,
} from "./email-queue-source.ts";
import {
  notificationWorkClasses,
  type NotificationWorkClass,
} from "./notification-work-class.ts";
import type { NotificationRuntimeConfiguration } from "./notification-runtime.ts";

export type NotificationLanes = Record<
  NotificationWorkClass,
  { outbox: OutboxQueueConfiguration; email: EmailQueueConfiguration }
>;
/** Validate the whole topology before starting any stage. Each returned stage
 * belongs in its own process/role; a generic v1 consumer is not a lane worker. */
export function notificationLaneConfigurations(
  lanes: NotificationLanes,
): NotificationRuntimeConfiguration[] {
  const queues = new Set<string>(),
    roles = new Set<string>();
  let region: string | undefined, account: string | undefined;
  const result: NotificationRuntimeConfiguration[] = [];
  for (const workClass of notificationWorkClasses) {
    const lane = lanes[workClass];
    if (!lane) throw Error("Both notification work classes are required");
    const sources = [
      outboxQueueSource(lane.outbox),
      emailQueueSource(lane.email),
    ];
    for (const source of sources) {
      if (source.workClass !== workClass)
        throw Error("Explicit matching notification work class required");
      if (region && (source.region !== region || source.accountId !== account))
        throw Error("Notification lanes must use one region and account");
      region = source.region;
      account = source.accountId;
      for (const q of [source.queueArn, source.deadLetterArn]) {
        if (queues.has(q))
          throw Error(
            "Notification work classes require separate queues and dead-letter queues",
          );
        queues.add(q);
      }
      for (const r of [source.publisherArn, source.consumerArn]) {
        if (roles.has(r))
          throw Error("Notification stages require dedicated roles");
        roles.add(r);
      }
    }
    result.push(
      { kind: "outbox-publisher", queue: lane.outbox },
      { kind: "outbox-consumer", queue: lane.outbox, email: lane.email },
      { kind: "email-publisher", queue: lane.email },
      { kind: "email-consumer", queue: lane.email },
    );
  }
  return result;
}
