import { mailAddress } from "./mail-identity.ts";
import { isVercel } from "./runtime-config.ts";
import fs from "node:fs";
import path from "node:path";
import { parse } from "dotenv";
import { z } from "zod";
import type { SmtpEmailConfiguration } from "./smtp-email.ts";

export function loadSmtpConfiguration(): SmtpEmailConfiguration | null {
  if (isVercel) return parseSmtpSettings(process.env, true);
  const file = path.resolve(".local/smtp-settings.env");
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw Error("SMTP settings require a private owner-controlled file.");
  return parseSmtpSettings(parse(fs.readFileSync(file)));
}

export function parseSmtpSettings(
  c: Record<string, string | undefined>,
  hosted = false,
): SmtpEmailConfiguration | null {
  if (hosted && !c.SMTP_ALLOWED_RECIPIENTS?.trim())
    throw Error("Staging SMTP requires a recipient allowlist.");
  if (
    c.SMTP_HOST !== "smtp.gmail.com" ||
    c.SMTP_PORT !== "465" ||
    c.SMTP_USER !== mailAddress()
  )
    throw Error("Unsupported SMTP account configuration.");
  const password = (c.SMTP_APP_PASSWORD || "").replace(/\s/g, "");
  if (!password) return null;
  if (!/^[a-z]{16}$/i.test(password))
    throw Error("Invalid SMTP app credential configuration.");
  const recipients = z
    .array(z.email())
    .min(1)
    .max(20)
    .parse(
      (c.SMTP_ALLOWED_RECIPIENTS || c.SMTP_USER)
        .split(",")
        .map((s) => s.trim().toLowerCase()),
    );
  return {
    host: "smtp.gmail.com",
    port: 465,
    user: mailAddress(),
    password,
    recipients,
  };
}
