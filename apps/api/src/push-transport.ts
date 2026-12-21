export class PushTransportError extends Error {
  constructor(
    readonly outcome:
      "retryable" | "permanent" | "ambiguous" | "invalid_token" | "expired",
  ) {
    super(`Push transport ${outcome}`);
  }
}
export type PushTarget = { platform: "ios" | "android"; token: string };
export type PushAttempt = { jobId: string; claimToken: string };
export type PushNotice = {
  notificationId: string;
  recipientId: string;
  expiresAt: number;
};
export type PushTransport = {
  kind: "sns";
  scope: string;
  prepare(
    target: PushTarget,
    attempt: PushAttempt,
  ): Promise<{ endpoint: string }>;
  send(
    notice: PushNotice,
    attempt: PushAttempt,
  ): Promise<{ messageId: string }>;
};
