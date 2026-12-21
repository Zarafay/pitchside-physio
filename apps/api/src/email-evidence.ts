import { mailAddress } from "./mail-identity.ts";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";

export function emailContentHash(subject: string, text: string) {
  return createHash("sha256")
    .update(JSON.stringify([subject, text.replace(/\r\n/g, "\n").trimEnd()]))
    .digest("hex");
}

export type EmailSnapshot = {
  email_provider?: string | null;
  smtp_message_id: string;
  smtp_recipient: string;
  smtp_content_hash: string;
};
export type CaptureEvidence =
  | { outcome: "matched"; capture_id: string }
  | { outcome: "not_found" | "mismatch" | "multiple" | "unavailable" };
const address = z.object({ Address: z.string() });
const searchSchema = z.object({
  messages_count: z.number().int().nonnegative(),
  messages: z.array(z.object({ ID: z.string().min(1).max(200) })).max(2),
});
const messageSchema = z.object({
  ID: z.string(),
  MessageID: z.string(),
  From: address,
  To: z.array(address),
  Cc: z.array(address).nullable(),
  Bcc: z.array(address).nullable(),
  Subject: z.string(),
  Text: z.string(),
});

// Internal read-only adapter. No route accepts a URL, provider ID or evidence
// supplied by the browser. Fixed loopback host, configured local Mailpit port.
export async function findLocalCapture(
  snapshot: EmailSnapshot,
  request: typeof fetch = fetch,
): Promise<CaptureEvidence> {
  if (snapshot.email_provider && snapshot.email_provider !== "mailpit")
    return { outcome: "unavailable" };
  if (process.env.APP_ENV !== "local") return { outcome: "unavailable" };
  const config = JSON.parse(fs.readFileSync("supabase/config.jsonc", "utf8"));
  const port = config.local_smtp.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return { outcome: "unavailable" };
  const origin = `http://127.0.0.1:${port}`;
  // One deadline for the entire lookup, including response body consumption.
  const signal = AbortSignal.timeout(5000);
  async function read(path: string, limit: number) {
    const response = await request(origin + path, {
      signal,
      redirect: "error",
    });
    if (!response.ok || !response.body)
      throw new Error("Capture lookup unavailable");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error("Capture response exceeded limit");
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  try {
    const query = new URLSearchParams({
      query: `message-id:${snapshot.smtp_message_id}`,
      limit: "2",
    });
    const found = searchSchema.parse(
      await read(`/api/v1/search?${query}`, 32768),
    );
    if (found.messages_count === 0 && found.messages.length === 0)
      return { outcome: "not_found" };
    if (found.messages_count > 1 || found.messages.length > 1)
      return { outcome: "multiple" };
    if (found.messages_count !== 1 || found.messages.length !== 1)
      return { outcome: "unavailable" };
    const id = found.messages[0].ID;
    // Mailpit GET message also marks that local capture read. This never changes
    // the application's inbox unread state and is not a recipient read receipt.
    const mail = messageSchema.parse(
      await read(`/api/v1/message/${encodeURIComponent(id)}`, 131072),
    );
    if (
      mail.ID !== id ||
      mail.MessageID !== snapshot.smtp_message_id ||
      mail.From.Address !== mailAddress() ||
      mail.To.length !== 1 ||
      mail.To[0].Address !== snapshot.smtp_recipient ||
      (mail.Cc?.length || 0) !== 0 ||
      (mail.Bcc?.length || 0) !== 0 ||
      emailContentHash(mail.Subject, mail.Text) !== snapshot.smtp_content_hash
    )
      return { outcome: "mismatch" };
    return { outcome: "matched", capture_id: id };
  } catch {
    // Never include SMTP content, recipients or raw provider response in errors.
    return { outcome: "unavailable" };
  }
}
