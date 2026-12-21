import { z } from "zod";
import {
  outboxQueueSource,
  type OutboxQueueConfiguration,
} from "./outbox-queue-source.ts";
export type EmailQueueConfiguration = OutboxQueueConfiguration & {
  configurationSet: string;
};
export function emailQueueSource(input: EmailQueueConfiguration) {
  const { configurationSet, ...queue } = input;
  const set = z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .parse(configurationSet);
  const s = outboxQueueSource(queue);
  const providerScope = JSON.stringify([
    s.region,
    s.accountId,
    set,
    "pitchsidephysio.ie",
  ]);
  return Object.freeze({
    ...s,
    configurationSet: set,
    providerScope,
    scope: JSON.stringify([
      s.workClass ? "email.v2" : "email.v1",
      s.region,
      s.accountId,
      s.queueName,
      set,
      "pitchsidephysio.ie",
      ...(s.workClass ? [s.workClass] : []),
    ]),
  });
}
export type EmailQueueSource = ReturnType<typeof emailQueueSource>;
