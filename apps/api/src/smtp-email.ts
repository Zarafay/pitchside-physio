import { mailAddress, mailSender } from "./mail-identity.ts";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { z } from "zod";
import {
  EmailTransportError,
  type EmailAttempt,
  type EmailTransport,
} from "./email-transport.ts";

const configShape = z
  .object({
    host: z.literal("smtp.gmail.com"),
    port: z.literal(465),
    user: z.email(),
    password: z.string().regex(/^[a-z]{16}$/i),
    recipients: z.array(z.email()).max(20),
  })
  .strict();
export type SmtpEmailConfiguration = z.infer<typeof configShape>;
type Connection = {
  verify(): Promise<unknown>;
  sendMail(
    mail: SendMailOptions,
  ): Promise<{ messageId: string; accepted?: unknown[]; rejected?: unknown[] }>;
  close(): void;
};

/** Explicit, locally configured SMTP transport. It is never selected by a
 * browser request or by a Mailpit worker, and never rewrites the recipient. */
export function createSmtpEmailTransport(
  input: SmtpEmailConfiguration,
  connection?: Connection,
): EmailTransport & { close(): void } {
  const c = configShape.parse(input);
  if (c.user !== mailAddress()) throw Error("SMTP identity must match the approved sender.");
  const sender = mailSender();
  const allowed = new Set(c.recipients.map((s) => s.toLowerCase()));
  const smtp: Connection =
    connection ??
    nodemailer.createTransport({
      host: c.host,
      port: c.port,
      secure: true,
      auth: { user: c.user, pass: c.password },
      tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 15000,
      logger: false,
      debug: false,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  const prepared = new WeakSet<EmailAttempt>();
  return {
    kind: "smtp",
    scope: JSON.stringify([c.host, c.port, c.user]),
    async prepare(attempt) {
      prepared.delete(attempt);
      z.uuid().parse(attempt.deliveryId);
      z.uuid().parse(attempt.claimToken);
      try {
        await smtp.verify();
        prepared.add(attempt);
      } catch (error: any) {
        throw new EmailTransportError(
          error?.code === "EAUTH" ? "permanent" : "retryable",
        );
      }
    },
    async send(mail, attempt) {
      if (!prepared.delete(attempt)) throw new EmailTransportError("permanent");
      const recipient =
        typeof mail.to === "string" ? mail.to.toLowerCase() : "";
      // The server assigns the purpose. No HTTP request supplies a recipient
      // or content directly to this transport.
      const hosted = process.env.VERCEL === "1" && process.env.APP_ENV === "staging";
      const routed = hosted && (
        (attempt.family === "auth" &&
          ["signup", "recovery", "email_change", "reauthentication"].includes(attempt.authAction ?? "")) ||
        (!attempt.family && (attempt.smtpPurpose === "catalog" || attempt.smtpPurpose === "guest"))
      );
      if (
        !z.email().max(320).safeParse(recipient).success ||
        (hosted ? !routed : !allowed.has(recipient)) ||
        mail.from !== sender ||
        mail.cc ||
        mail.bcc ||
        mail.attachments ||
        mail.raw ||
        mail.envelope ||
        mail.sender ||
        typeof mail.subject !== "string" ||
        /[\r\n]/.test(mail.subject) ||
        typeof mail.text !== "string" ||
        typeof mail.html !== "string"
      )
        throw new EmailTransportError("permanent");
      try {
        const result = await smtp.sendMail({
          ...mail,
          disableFileAccess: true,
          disableUrlAccess: true,
        });
        if (
          !result.messageId ||
          result.accepted?.length !== 1 ||
          String(result.accepted[0]).toLowerCase() !== recipient ||
          result.rejected?.length
        )
          throw new EmailTransportError("ambiguous");
        return { messageId: result.messageId };
      } catch (error: any) {
        if (error instanceof EmailTransportError) throw error;
        if (
          Number.isInteger(error?.responseCode) &&
          error.responseCode >= 400 &&
          error.responseCode <= 599
        )
          throw new EmailTransportError(
            error.responseCode < 500 ? "retryable" : "permanent",
          );
        // A dropped connection can follow SMTP acceptance; never auto-resend it.
        throw new EmailTransportError("ambiguous");
      }
    },
    close: () => smtp.close(),
  };
}
