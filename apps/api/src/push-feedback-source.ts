import { createHash } from "node:crypto";
import { z } from "zod";
import { snsPushSource, type SnsPushConfiguration } from "./sns-push.ts";
import { matchesFeedbackPolicy } from "./ses-feedback-source.ts";
export type PushFeedbackConfiguration = {
  push: SnsPushConfiguration;
  queueName: string;
  forwarderRoleName: string;
  consumerRoleName: string;
  logs: { name: string; application: string }[];
};
export function pushFeedbackSource(input: PushFeedbackConfiguration) {
  const push = snsPushSource(input.push);
  const c = z
    .object({
      queueName: z.string().regex(/^[A-Za-z0-9_-]{1,76}$/),
      forwarderRoleName: z.string().regex(/^[A-Za-z0-9_+=,.@-]{1,64}$/),
      consumerRoleName: z.string().regex(/^[A-Za-z0-9_+=,.@-]{1,64}$/),
      logs: z
        .array(
          z
            .object({
              name: z.string().regex(/^[A-Za-z0-9_./#-]{1,512}$/),
              application: z.string(),
            })
            .strict(),
        )
        .min(2)
        .max(4),
    })
    .strict()
    .parse({
      queueName: input.queueName,
      forwarderRoleName: input.forwarderRoleName,
      consumerRoleName: input.consumerRoleName,
      logs: input.logs,
    });
  if (
    c.forwarderRoleName === c.consumerRoleName ||
    new Set(c.logs.map((l) => l.name)).size !== c.logs.length ||
    c.logs.some(
      (l) =>
        ![push.androidApplication, push.iosApplication].includes(l.application),
    ) ||
    ![push.androidApplication, push.iosApplication].every((a) =>
      c.logs.some((l) => l.application === a),
    )
  )
    throw Error("Invalid push feedback log binding");
  const queueArn = `arn:aws:sqs:${push.region}:${push.accountId}:${c.queueName}`;
  const roleArn = `arn:aws:iam::${push.accountId}:role/${c.forwarderRoleName}`;
  return Object.freeze({
    ...c,
    push,
    queueArn,
    roleArn,
    queueUrl: `https://sqs.${push.region}.amazonaws.com/${push.accountId}/${c.queueName}`,
    deadLetterArn: queueArn + "-dlq",
    scope: createHash("sha256")
      .update(
        JSON.stringify([
          push.scope,
          queueArn,
          roleArn,
          [...c.logs].sort((a, b) => a.name.localeCompare(b.name)),
        ]),
      )
      .digest("hex"),
  });
}
export type PushFeedbackSource = ReturnType<typeof pushFeedbackSource>;
export function pushFeedbackPolicy(source: PushFeedbackSource) {
  return {
    Version: "2012-10-17",
    Statement: [
      ...[
        "sqs:ReceiveMessage",
        "sqs:DeleteMessage",
        "sqs:ChangeMessageVisibility",
      ].map((Action) => ({
        Effect: "Deny",
        Principal: "*",
        Action,
        Resource: source.queueArn,
        Condition: {
          ArnNotEquals: {
            "aws:PrincipalArn": `arn:aws:iam::${source.push.accountId}:role/${source.consumerRoleName}`,
          },
        },
      })),
      {
        Effect: "Allow",
        Principal: { AWS: source.roleArn },
        Action: "sqs:SendMessage",
        Resource: source.queueArn,
      },
      {
        Effect: "Deny",
        Principal: "*",
        Action: "sqs:SendMessage",
        Resource: source.queueArn,
        Condition: { ArnNotEquals: { "aws:PrincipalArn": source.roleArn } },
      },
      {
        Effect: "Deny",
        Principal: "*",
        Action: "sqs:*",
        Resource: source.queueArn,
        Condition: { Bool: { "aws:SecureTransport": "false" } },
      },
    ],
  };
}
export function matchesPushFeedbackPolicy(
  raw: string | undefined,
  source: PushFeedbackSource,
) {
  // Same exact-clause checker as SES; explicit Deny survives extra Allow clauses.
  return matchesFeedbackPolicy(raw, pushFeedbackPolicy(source) as any);
}
