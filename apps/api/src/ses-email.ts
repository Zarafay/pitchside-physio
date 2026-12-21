import { mailSender } from "./mail-identity.ts";
import {
  SESv2Client,
  SendEmailCommand,
  type SESv2ClientConfig,
} from "@aws-sdk/client-sesv2";
import { STSClient, GetCallerIdentityCommand } from "@aws-sdk/client-sts";
import type { SendMailOptions } from "nodemailer";
import { z } from "zod";
import {
  EmailTransportError,
  type EmailAttempt,
  type EmailTransport,
} from "./email-transport.ts";

const configSchema = z
  .object({
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
    accountId: z.string().regex(/^\d{12}$/),
    configurationSet: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  })
  .strict();
export type SesEmailConfiguration = z.infer<typeof configSchema>;
type OfflineSDK = {
  // An intercepted SDK handler is mandatory in local development. No endpoint
  // URL or credentials can turn the local API/worker into a cloud mail sender.
  requestHandler: NonNullable<SESv2ClientConfig["requestHandler"]>;
  credentials: { accessKeyId: string; secretAccessKey: string };
};

function classifySendFailure(error: any): EmailTransportError {
  if (error instanceof EmailTransportError) return error;
  const status = error?.$metadata?.httpStatusCode;
  if (
    status === 400 &&
    [
      "AccountSuspendedException",
      "SendingPausedException",
      "MailFromDomainNotVerifiedException",
    ].includes(error?.name)
  )
    return new EmailTransportError("permanent", "blocked");
  // Only explicit service rejection is safe to retry. A connection reset,
  // timeout, unknown response or server error may follow actual acceptance.
  if (status === 429 && error?.name === "TooManyRequestsException")
    return new EmailTransportError("retryable");
  if (
    [400, 403, 404].includes(status) &&
    [
      "BadRequestException",
      "MessageRejected",
      "AccountSuspendedException",
      "MailFromDomainNotVerifiedException",
      "NotFoundException",
      "SendingPausedException",
      "LimitExceededException",
      "AccessDeniedException",
      "UnrecognizedClientException",
      "InvalidSignatureException",
    ].includes(error?.name)
  )
    return new EmailTransportError("permanent");
  return new EmailTransportError("ambiguous");
}

function input(
  mail: SendMailOptions,
  attempt: EmailAttempt,
  config: SesEmailConfiguration,
) {
  // One recipient per durable delivery; never permit accidental CC/BCC, raw
  // messages, remote content, attachment reads or a caller-selected sender.
  if (
    mail.from !== mailSender() ||
    mail.cc ||
    mail.bcc ||
    mail.attachments ||
    mail.raw ||
    mail.envelope
  )
    throw new EmailTransportError("permanent");
  const parsed = z
    .object({
      to: z.email().max(320),
      subject: z
        .string()
        .min(1)
        .max(998)
        .refine((v) => !/[\r\n]/.test(v)),
      text: z.string().min(1).max(262144),
      html: z.string().min(1).max(262144),
      deliveryId: z.uuid(),
      claimToken: z.uuid(),
      family: z.literal("auth").optional(),
    })
    .safeParse({
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
      html: mail.html,
      ...attempt,
    });
  if (!parsed.success) throw new EmailTransportError("permanent");
  const m = parsed.data;
  return {
    FromEmailAddress: mailSender(),
    FromEmailAddressIdentityArn: `arn:aws:ses:${config.region}:${config.accountId}:identity/pitchsidephysio.ie`,
    Destination: { ToAddresses: [m.to] },
    ConfigurationSetName: config.configurationSet,
    EmailTags: [
      { Name: "pitchside_delivery", Value: m.deliveryId },
      { Name: "pitchside_attempt", Value: m.claimToken },
      ...(m.family ? [{ Name: "pitchside_family", Value: m.family }] : []),
    ],
    Content: {
      Simple: {
        Subject: { Data: m.subject, Charset: "UTF-8" },
        Body: {
          Text: { Data: m.text, Charset: "UTF-8" },
          Html: { Data: m.html, Charset: "UTF-8" },
        },
      },
    },
  };
}

export function createSesEmailTransport(
  configuration: SesEmailConfiguration,
  offline?: OfflineSDK,
): EmailTransport & { close(): void } {
  const parsed = configSchema.safeParse(configuration);
  if (!parsed.success || (process.env.APP_ENV === "local" && !offline))
    throw new EmailTransportError("permanent");
  const config = Object.freeze(parsed.data);
  const options = {
    region: config.region,
    // SendEmail has no idempotency token. Hidden SDK retries can duplicate mail.
    maxAttempts: 1,
    ignoreConfiguredEndpointUrls: true,
    requestHandler: offline?.requestHandler ?? {
      connectionTimeout: 3000,
      requestTimeout: 15000,
    },
    ...(offline ? { credentials: offline.credentials } : {}),
  };
  const ses = new SESv2Client(options),
    sts = new STSClient(options);
  const verified = new WeakSet<EmailAttempt>();
  return {
    kind: "ses",
    scope: JSON.stringify([
      config.region,
      config.accountId,
      config.configurationSet,
      "pitchsidephysio.ie",
    ]),
    async prepare(attempt) {
      verified.delete(attempt);
      try {
        const identity = await sts.send(new GetCallerIdentityCommand({}), {
          abortSignal: AbortSignal.timeout(5000),
        });
        if (
          identity.Account !== config.accountId ||
          !identity.Arn?.startsWith(`arn:aws:`) ||
          identity.Arn.split(":")[4] !== config.accountId
        )
          throw new EmailTransportError("permanent");
        verified.add(attempt);
      } catch (error) {
        // This operation is read-only and precedes the send boundary.
        if (error instanceof EmailTransportError) throw error;
        throw new EmailTransportError("retryable");
      }
    },
    async send(mail, attempt) {
      if (!verified.has(attempt)) throw new EmailTransportError("permanent");
      verified.delete(attempt); // Every attempt requires a fresh identity check.
      const request = input(mail, attempt, config);
      try {
        const response = await ses.send(new SendEmailCommand(request), {
          abortSignal: AbortSignal.timeout(20000),
        });
        if (
          !response.MessageId ||
          !/^[A-Za-z0-9_-]{1,200}$/.test(response.MessageId)
        )
          throw new EmailTransportError("ambiguous");
        // SES acceptance is not proof of recipient-server delivery.
        return { messageId: response.MessageId };
      } catch (error) {
        throw classifySendFailure(error);
      }
    },
    close() {
      ses.destroy();
      sts.destroy();
    },
  };
}
