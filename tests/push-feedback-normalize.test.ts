import { it, expect } from "vitest";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  normalizePushLogs,
  feedbackDigest,
} from "../apps/api/src/push-feedback-normalize.ts";
import {
  pushFeedbackSource,
  pushFeedbackPolicy,
  matchesPushFeedbackPolicy,
} from "../apps/api/src/push-feedback-source.ts";
import {
  pushFeedbackConfiguration as config,
  pushFeedbackTestSource as source,
  cloudwatchBatch,
  providerLog,
} from "./helpers/push-feedback.ts";

it("redacts raw tokens and upstream responses while preserving exact source/message identity", () => {
  const log = providerLog();
  const [r] = normalizePushLogs(source, cloudwatchBatch([log]));
  expect(r.result).toMatchObject({
    type: "delivery",
    providerId: log.notification.messageId,
    tokenHash: feedbackDigest(log.delivery.token),
    status: "SUCCESS",
    invalidToken: false,
  });
  expect(JSON.stringify(r)).not.toContain(log.delivery.token);
  expect(JSON.stringify(r)).not.toContain(log.delivery.providerResponse);
});
it("accepts the documented SNS UTC timestamp and rejects malformed dates", () => {
  const log = providerLog();
  log.notification.timestamp = "2026-12-03 05:00:00.125";
  expect(
    normalizePushLogs(source, cloudwatchBatch([log]))[0].result,
  ).toMatchObject({ publishedAt: "2026-12-03T05:00:00.125Z" });
  log.notification.timestamp = "2026-99-99 88:00:00";
  expect(normalizePushLogs(source, cloudwatchBatch([log]))[0].result.type).toBe(
    "invalid",
  );
});
it("rejects another account/group and bounds compressed payload expansion", () => {
  for (const change of [{ owner: "999999999999" }, { logGroup: "/untrusted" }])
    expect(() =>
      normalizePushLogs(source, cloudwatchBatch([providerLog()], change)),
    ).toThrow("Invalid push log envelope");
  expect(() =>
    normalizePushLogs(source, {
      awslogs: {
        data: gzipSync("x".repeat(5 * 1024 * 1024)).toString("base64"),
      },
    }),
  ).toThrow("Invalid push log envelope");
});
it("turns an invalid endpoint or status into a digest-only poison record without blocking good records", () => {
  const bad = providerLog({
    endpoint:
      "arn:aws:sns:eu-west-1:999999999999:endpoint/GCM/offline-feedback/11111111-1111-4111-8111-111111111111",
  });
  const inconsistent = providerLog();
  inconsistent.delivery.statusCode = 503;
  const records = normalizePushLogs(
    source,
    cloudwatchBatch([bad, inconsistent, providerLog()]),
  );
  expect(records.map((r) => r.result.type)).toEqual([
    "invalid",
    "invalid",
    "delivery",
  ]);
  expect(JSON.stringify(records)).not.toContain("999999999999");
});
it("classifies only explicit FCM unregistered responses as invalid tokens", () => {
  expect(
    normalizePushLogs(
      source,
      cloudwatchBatch([providerLog({ status: "FAILURE", invalid: true })]),
    )[0].result,
  ).toMatchObject({ invalidToken: true });
  const log = providerLog({ status: "FAILURE" });
  log.delivery.providerResponse = "UNREGISTERED";
  expect(
    normalizePushLogs(source, cloudwatchBatch([log]))[0].result,
  ).toMatchObject({ invalidToken: false });
});
it("classifies APNs unregistered separately and permits missing token without inventing one", () => {
  const log = providerLog({
    status: "FAILURE",
    endpoint:
      config.push.iosApplication.replace(":app/", ":endpoint/") +
      "/11111111-1111-4111-8111-111111111111",
  });
  log.delivery.statusCode = 410;
  log.delivery.providerResponse = JSON.stringify({ reason: "Unregistered" });
  delete (log.delivery as any).token;
  expect(
    normalizePushLogs(
      source,
      cloudwatchBatch([log], { logGroup: "/offline/push/ios" }),
    )[0].result,
  ).toMatchObject({ invalidToken: true, tokenHash: null });
});
it("handles control messages and invalid JSON without retaining original log content", () => {
  expect(
    normalizePushLogs(
      source,
      cloudwatchBatch([], { messageType: "CONTROL_MESSAGE" }),
    ),
  ).toEqual([]);
  const b = cloudwatchBatch([providerLog()]);
  const decoded = JSON.parse(
    gunzipSync(Buffer.from(b.awslogs.data, "base64")).toString(),
  );
  decoded.logEvents[0].message = "private malformed raw token";
  b.awslogs.data = gzipSync(JSON.stringify(decoded)).toString("base64");
  const r = normalizePushLogs(source, b);
  expect(r[0].result.type).toBe("invalid");
  expect(JSON.stringify(r)).not.toContain("private malformed");
});
it("pins both application identities and requires explicit queue source and TLS denies", () => {
  expect(() =>
    pushFeedbackSource({
      ...config,
      push: { ...config.push, accountId: "999999999999" },
    }),
  ).toThrow();
  expect(() =>
    pushFeedbackSource({ ...config, logs: [config.logs[0], config.logs[0]] }),
  ).toThrow();
  const p = pushFeedbackPolicy(source);
  expect(matchesPushFeedbackPolicy(JSON.stringify(p), source)).toBe(true);
  expect(
    matchesPushFeedbackPolicy(
      JSON.stringify({ ...p, Statement: p.Statement.slice(0, 1) }),
      source,
    ),
  ).toBe(false);
  expect(
    matchesPushFeedbackPolicy(
      JSON.stringify({
        ...p,
        Statement: [
          ...p.Statement,
          {
            Effect: "Allow",
            Principal: "*",
            Action: "sqs:SendMessage",
            Resource: source.queueArn,
          },
        ],
      }),
      source,
    ),
  ).toBe(true);
});
