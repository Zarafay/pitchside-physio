import type { SendMailOptions } from "nodemailer";

export type EmailFailure = "retryable" | "permanent" | "ambiguous";
// The worker persists only its own fixed messages, never provider error bodies.
export class EmailTransportError extends Error {
  constructor(
    readonly outcome: EmailFailure,
    readonly providerHealth?: "blocked",
  ) {
    super(`Email transport ${outcome}`);
  }
}
export type EmailAttempt = {
  deliveryId: string;
  claimToken: string;
  family?: "auth";
  authAction?: string;
  smtpPurpose?: "catalog" | "guest";
};
export type EmailTransport = {
  kind: "mailpit" | "ses" | "smtp";
  // Stable, non-secret sending identity. Bound before the first provider call.
  scope: string;
  prepare?: (attempt: EmailAttempt) => Promise<void>;
  send: (
    mail: SendMailOptions,
    attempt: EmailAttempt,
  ) => Promise<{ messageId: string }>;
};
