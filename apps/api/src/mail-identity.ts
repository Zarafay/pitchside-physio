import { z } from "zod";

// Public From address, independent of the private SMTP login and password.
// Capture and mocked transports can run without a real sender.
export function mailAddress() {
  const raw = process.env.MAIL_FROM_ADDRESS;
  if (!raw && process.env.APP_ENV !== "production") return "support@example.test";
  const result = z.email().max(254).safeParse(raw);
  if (!result.success || /[<>&"'\s]/.test(result.data))
    throw new Error("Set a valid MAIL_FROM_ADDRESS for the mail worker.");
  return result.data.toLowerCase();
}

export const mailSender = () => `Pitchside Physio <${mailAddress()}>`;
