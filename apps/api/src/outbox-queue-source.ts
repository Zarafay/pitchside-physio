import { z } from "zod";
import { notificationWorkClassShape } from "./notification-work-class.ts";
const configuration = z
  .object({
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
    accountId: z.string().regex(/^\d{12}$/),
    queueName: z.string().regex(/^[A-Za-z0-9_-]{1,76}$/),
    publisherRole: z.string().regex(/^[A-Za-z0-9+=,.@_-]{1,64}$/),
    consumerRole: z.string().regex(/^[A-Za-z0-9+=,.@_-]{1,64}$/),
    workClass: notificationWorkClassShape.optional(),
  })
  .strict()
  .refine(
    (c) => c.publisherRole !== c.consumerRole,
    "Separate publisher and consumer roles are required",
  );
export type OutboxQueueConfiguration = z.infer<typeof configuration>;
export function outboxQueueSource(input: OutboxQueueConfiguration) {
  const c = configuration.parse(input);
  const queueArn = `arn:aws:sqs:${c.region}:${c.accountId}:${c.queueName}`;
  return Object.freeze({
    ...c,
    queueArn,
    queueUrl: `https://sqs.${c.region}.amazonaws.com/${c.accountId}/${c.queueName}`,
    deadLetterArn: `${queueArn}-dlq`,
    publisherArn: `arn:aws:iam::${c.accountId}:role/${c.publisherRole}`,
    consumerArn: `arn:aws:iam::${c.accountId}:role/${c.consumerRole}`,
    scope: JSON.stringify(
      c.workClass
        ? ["outbox.v2", c.region, c.accountId, c.queueName, c.workClass]
        : ["outbox.v1", c.region, c.accountId, c.queueName],
    ),
  });
}
export type OutboxQueueSource = ReturnType<typeof outboxQueueSource>;
export function outboxQueuePolicy(s: OutboxQueueSource) {
  const consume = [
    "sqs:ReceiveMessage",
    "sqs:DeleteMessage",
    "sqs:ChangeMessageVisibility",
  ];
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { AWS: s.publisherArn },
        Action: "sqs:SendMessage",
        Resource: s.queueArn,
      },
      {
        Effect: "Deny",
        Principal: "*",
        Action: "sqs:SendMessage",
        Resource: s.queueArn,
        Condition: { ArnNotEquals: { "aws:PrincipalArn": s.publisherArn } },
      },
      {
        Effect: "Allow",
        Principal: { AWS: s.consumerArn },
        Action: consume,
        Resource: s.queueArn,
      },
      {
        Effect: "Deny",
        Principal: "*",
        Action: consume,
        Resource: s.queueArn,
        Condition: { ArnNotEquals: { "aws:PrincipalArn": s.consumerArn } },
      },
      {
        Effect: "Deny",
        Principal: "*",
        Action: "sqs:*",
        Resource: s.queueArn,
        Condition: { Bool: { "aws:SecureTransport": "false" } },
      },
    ],
  };
}
const canonical = (x: any): string =>
  JSON.stringify(x, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
export function matchesOutboxQueuePolicy(
  raw: string | undefined,
  s: OutboxQueueSource,
) {
  if (!raw || raw.length > 65536) return false;
  try {
    const p = JSON.parse(raw);
    return (
      p.Version === "2012-10-17" &&
      Array.isArray(p.Statement) &&
      outboxQueuePolicy(s).Statement.every((e) =>
        p.Statement.some((candidate: any) => {
          const { Sid, ...rest } = candidate;
          return canonical(rest) === canonical(e);
        }),
      )
    );
  } catch {
    return false;
  }
}
