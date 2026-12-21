import {
  claimGuestVerificationMail,
  deliverGuestVerificationMail,
} from "./guest-support-mail.ts";
import {
  claimGuestUpdate,
  deliverGuestUpdate,
} from "./guest-support-updates.ts";
import { createSmtpEmailTransport } from "./smtp-email.ts";
import { loadSmtpConfiguration } from "./smtp-configuration.ts";
import { EmailTransportError } from "./email-transport.ts";
import { isVercel } from "./runtime-config.ts";

// Guest delivery uses its own proof and lease checks. The same staging
// recipient allowlist applies at the SMTP boundary. Never redirect a code.
export async function processStagingGuestEmail() {
  if (!isVercel || process.env.APP_ENV !== "staging")
    throw Error("Staging required");
  const config = loadSmtpConfiguration();
  if (!config) throw Error("Missing staging SMTP settings");
  const transport = createSmtpEmailTransport(config);
  try {
    for (const [claimNext, deliver] of [
      [claimGuestVerificationMail, deliverGuestVerificationMail],
      [claimGuestUpdate, deliverGuestUpdate],
    ] as const) {
      const claim = await claimNext();
      if (!claim) continue;
      await deliver(claim, async (mail) => {
        if (
          typeof mail.to !== "string" ||
          !config.recipients.includes(mail.to.toLowerCase()) ||
          typeof mail.text !== "string"
        )
          throw new EmailTransportError("permanent");
        const attempt = { deliveryId: claim.id, claimToken: claim.claim_token };
        const html =
          "<pre>" +
          mail.text
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;") +
          "</pre>";
        await transport.prepare?.(attempt);
        return transport.send({ ...mail, html }, attempt);
      });
    }
  } finally {
    transport.close();
  }
}
