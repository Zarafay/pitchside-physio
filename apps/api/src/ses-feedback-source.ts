import { z } from "zod";
export const feedbackConfiguration = z
  .object({
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
    accountId: z.string().regex(/^\d{12}$/),
    configurationSet: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    topicName: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
    queueName: z.string().regex(/^[A-Za-z0-9_-]{1,76}$/),
  })
  .strict();
export type FeedbackConfiguration = z.infer<typeof feedbackConfiguration>;
export function feedbackSource(input: FeedbackConfiguration) {
  const c = feedbackConfiguration.parse(input);
  return Object.freeze({
    ...c,
    topicArn: `arn:aws:sns:${c.region}:${c.accountId}:${c.topicName}`,
    queueArn: `arn:aws:sqs:${c.region}:${c.accountId}:${c.queueName}`,
    deadLetterArn: `arn:aws:sqs:${c.region}:${c.accountId}:${c.queueName}-dlq`,
    queueUrl: `https://sqs.${c.region}.amazonaws.com/${c.accountId}/${c.queueName}`,
    configurationArn: `arn:aws:ses:${c.region}:${c.accountId}:configuration-set/${c.configurationSet}`,
    identityArn: `arn:aws:ses:${c.region}:${c.accountId}:identity/pitchsidephysio.ie`,
    scope: JSON.stringify([
      c.region,
      c.accountId,
      c.configurationSet,
      "pitchsidephysio.ie",
    ]),
  });
}
export type FeedbackSource = ReturnType<typeof feedbackSource>;
// Exact source restriction also denies direct IAM Publish/SendMessage calls
// lacking service-owned SourceArn context. The consumer verifies these clauses.
export function feedbackPolicy(
  action: string,
  resource: string,
  service: string,
  sourceArn: string,
  accountId: string,
) {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "AllowExpectedService",
        Effect: "Allow",
        Principal: { Service: service },
        Action: action,
        Resource: resource,
        Condition: {
          ArnEquals: { "aws:SourceArn": sourceArn },
          StringEquals: { "aws:SourceAccount": accountId },
        },
      },
      {
        Sid: "DenyOtherSources",
        Effect: "Deny",
        Principal: "*",
        Action: action,
        Resource: resource,
        Condition: { ArnNotEquals: { "aws:SourceArn": sourceArn } },
      },
      {
        Sid: "DenyInsecureTransport",
        Effect: "Deny",
        Principal: "*",
        Action: action,
        Resource: resource,
        Condition: { Bool: { "aws:SecureTransport": "false" } },
      },
    ],
  };
}
function canonical(value: any): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export function matchesFeedbackPolicy(
  raw: string | undefined,
  expected: ReturnType<typeof feedbackPolicy>,
) {
  if (!raw || raw.length > 65536) return false;
  try {
    const p = JSON.parse(raw);
    return (
      p.Version === "2012-10-17" &&
      Array.isArray(p.Statement) &&
      expected.Statement.every((e) =>
        p.Statement.some(
          (s: any) =>
            s.Effect === e.Effect &&
            canonical(s.Principal) === canonical(e.Principal) &&
            s.Action === e.Action &&
            s.Resource === e.Resource &&
            canonical(s.Condition) === canonical(e.Condition),
        ),
      )
    );
  } catch {
    return false;
  }
}
