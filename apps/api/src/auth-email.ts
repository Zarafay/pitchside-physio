import { mailAddress, mailSender } from "./mail-identity.ts";
import { authRedirect, webLink } from "./origins.ts";
import { createHash } from "node:crypto";
import {
  loadAuthEmailPrivateKey,
  AuthEmailKeyUnavailable,
} from "./auth-email-keys.ts";
export { authEmailKeyDirectory } from "./auth-email-keys.ts";
import { readMessage, decrypt } from "openpgp";
import nodemailer, { type SendMailOptions } from "nodemailer";
import { z } from "zod";
import { one, pool, transaction } from "./db.ts";
import { EmailTransportError, type EmailTransport } from "./email-transport.ts";

const actions = [
  "signup",
  "invite",
  "magiclink",
  "recovery",
  "email_change",
  "email",
  "reauthentication",
] as const;
const payloadSchema = z
  .object({
    job_id: z.uuid(),
    delivery_id: z.uuid(),
    user_id: z.uuid(),
    action: z.enum(actions),
    ordinal: z.number().int().min(0).max(1),
    to: z.email().max(320),
    token: z.string().regex(/^\d{6}$/),
    token_hash: z.string().max(256),
    redirect_to: z.string().max(2048),
    expires_at: z.iso.datetime({ offset: true }),
  })
  .strict();
const claimSchema = z.object({
  id: z.uuid(),
  user_id: z.uuid(),
  action: z.enum(actions),
  key_id: z.uuid(),
  key_public_digest: z.string().regex(/^[a-f0-9]{64}$/),
  claim_token: z.uuid(),
  expires_at: z.iso.datetime({ offset: true }),
  deliveries: z
    .array(
      z.object({
        id: z.uuid(),
        ordinal: z.number().int(),
        attempt_token: z.uuid(),
        ciphertext: z.string().max(24000),
      }),
    )
    .min(1)
    .max(2),
});
type Claim = z.infer<typeof claimSchema>;
type Item = Claim["deliveries"][number];
const escape = (v: string) =>
  v
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function mailFor(p: z.infer<typeof payloadSchema>): SendMailOptions {
  const titles = {
    signup: "Verify your Pitchside Physio email",
    email: "Verify your Pitchside Physio email",
    recovery: "Reset your Pitchside Physio password",
    email_change: "Confirm your Pitchside Physio email change",
    magiclink: "Sign in to Pitchside Physio",
    invite: "Your Pitchside Physio invitation",
    reauthentication: "Confirm your Pitchside Physio identity",
  };
  const attribute =
    p.action === "recovery"
      ? "data-recovery-code"
      : p.action === "email_change"
        ? "data-email-change-code"
        : "data-verification-code";
  const body =
    p.action === "email_change"
      ? "Enter both codes, one from each email address, in Email address settings."
      : p.action === "recovery"
        ? "Enter this code with your email and new password on the password reset screen."
        : "Enter this one-time code in the website or app.";
  let link = webLink(p.action === "email_change" ? "/settings" : "/verify-email");
  if (["recovery", "magiclink", "invite"].includes(p.action)) {
    const base = new URL(process.env.SUPABASE_URL!);
    const redirect = authRedirect(
      p.redirect_to || (p.action === "recovery" ? webLink("/reset-password") : undefined),
    );
    if (!/^[A-Za-z0-9_-]{16,256}$/.test(p.token_hash))
      throw Error("Invalid Auth email token binding");
    const url = new URL("/auth/v1/verify", base);
    url.search = new URLSearchParams({
      token: p.token_hash,
      type: p.action,
      redirect_to: redirect,
    }).toString();
    link = url.toString();
  }
  const notice =
    "The code expires 30 minutes after your request. Use the latest email if you requested another code. Never share your code. If you did not request this, ignore this email.";
  return {
    from: mailSender(),
    to: p.to,
    subject: titles[p.action],
    messageId: `<auth.${p.delivery_id}@local.pitchsidephysio.test>`,
    text: `${titles[p.action]}\n\n${body}\n\n${p.token}\n\n${notice}\n\n${link}`,
    html: `<div style="background:#f2f5f3;padding:32px;font-family:Arial,sans-serif"><div style="max-width:520px;margin:auto;background:white;padding:32px;border-radius:14px"><strong>PITCHSIDE PHYSIO</strong><h1>${escape(titles[p.action])}</h1><p>${escape(body)}</p><p style="font-size:32px;letter-spacing:6px;font-weight:bold" ${attribute}>${p.token}</p><p>${notice}</p><p><a href="${escape(link)}">Open Pitchside Physio</a></p><small>${process.env.VERCEL === "1" ? "Staging" : "Local development"} email · ${mailAddress()}</small></div></div>`,
  };
}

export async function decryptAuthEmail(claim: Claim, item: Item) {
  const key = await loadAuthEmailPrivateKey(claim.key_id);
  const digest = createHash("sha256")
    .update(key.toPublic().write())
    .digest("hex");
  if (digest !== claim.key_public_digest) throw new AuthEmailKeyUnavailable();
  const decrypted = await decrypt({
    message: await readMessage({
      binaryMessage: Buffer.from(item.ciphertext, "base64"),
    }),
    decryptionKeys: key,
  });
  const p = payloadSchema.parse(JSON.parse(String(decrypted.data)));
  if (
    p.job_id !== claim.id ||
    p.delivery_id !== item.id ||
    p.user_id !== claim.user_id ||
    p.action !== claim.action ||
    p.ordinal !== item.ordinal ||
    Date.parse(p.expires_at) !== Date.parse(claim.expires_at)
  )
    throw Error("Auth email payload binding mismatch");
  return mailFor(p);
}
async function finish(
  c: Claim,
  d: Item,
  result: string,
  pid: string | null = null,
) {
  return one(
    pool,
    "select private.finish_auth_email($1,$2,$3,$4,$5,$6) applied",
    [c.id, c.claim_token, d.id, d.attempt_token, result, pid],
  );
}
export async function dispatchAuthEmail(
  transport: EmailTransport,
  id?: string,
) {
  const raw = await one(
    pool,
    "select private.claim_auth_email($1,$2,$3) claim",
    [transport.kind, transport.scope, id ?? null],
  );
  if (!raw?.claim) return "idle" as const;
  const c = claimSchema.parse(raw.claim);
  const prepared: {
    item: Item;
    mail: SendMailOptions;
    attempt: { deliveryId: string; claimToken: string; family: "auth"; authAction: string };
  }[] = [];
  try {
    for (const item of c.deliveries) {
      const mail = await decryptAuthEmail(c, item);
      prepared.push({
        item,
        mail,
        attempt: {
          deliveryId: item.id,
          claimToken: item.attempt_token,
          family: "auth",
          authAction: c.action,
        },
      });
    }
  } catch (error) {
    const unavailable = error instanceof AuthEmailKeyUnavailable;
    for (const d of c.deliveries)
      await finish(c, d, unavailable ? "preflight" : "invalid_payload");
    // Surface an operational failure while preserving bounded retry; never log
    // the path, key, recipient, decrypted payload or provider error body.
    if (unavailable) throw error;
    return "held" as const;
  }
  try {
    for (const p of prepared) await transport.prepare?.(p.attempt);
  } catch {
    for (const d of c.deliveries) await finish(c, d, "preflight");
    return "retry" as const;
  }
  const boundary = await transaction(async (db) => {
    await db.query("set local lock_timeout='2s'");
    await db.query("set local statement_timeout='5s'");
    return one(db, "select private.start_auth_email($1,$2) result", [
      c.id,
      c.claim_token,
    ]);
  });
  if (boundary.result.outcome !== "started")
    return boundary.result.outcome as "deferred" | "invalid" | "suppressed";
  const admitted = z
    .array(z.object({ id: z.uuid(), attempt_token: z.uuid() }))
    .min(1)
    .max(2)
    .parse(boundary.result.deliveries);
  const sending = prepared.filter((p) =>
    admitted.some(
      (d) => d.id === p.item.id && d.attempt_token === p.item.attempt_token,
    ),
  );
  if (sending.length !== admitted.length)
    throw Error("Auth email admission binding mismatch");
  await Promise.all(
    sending.map(async (p) => {
      try {
        const result = await transport.send(p.mail, p.attempt);
        await finish(c, p.item, "accepted", result.messageId);
      } catch (error: any) {
        const explicit =
          error instanceof EmailTransportError ? error.outcome : null;
        const knownSMTP =
          transport.kind === "mailpit" &&
          (["ECONNECTION", "EDNS", "EAUTH", "EENVELOPE"].includes(
            error?.code,
          ) ||
            [421, 450, 451, 452, 550, 551, 552, 553, 554].includes(
              error?.responseCode,
            ));
        await finish(
          c,
          p.item,
          explicit === "retryable" || knownSMTP
            ? "retryable"
            : explicit === "permanent"
              ? "failed"
              : "ambiguous",
        );
      }
    }),
  );
  return "processed" as const;
}

export async function processLocalAuthEmail() {
  await pool.query("select private.maintain_auth_email()");
  const smtp = nodemailer.createTransport({
    host: "127.0.0.1",
    port: Number(process.env.LOCAL_SMTP_PORT || 55425),
    secure: false,
    ignoreTLS: true,
    connectionTimeout: 4000,
    greetingTimeout: 4000,
    socketTimeout: 5000,
  });
  try {
    for (let i = 0; i < 10; i++) {
      const result = await dispatchAuthEmail({
        kind: "mailpit",
        scope: "local-auth-v1",
        send: async (mail) => ({
          messageId: (await smtp.sendMail(mail)).messageId,
        }),
      });
      if (result === "idle") break;
    }
  } finally {
    smtp.close();
  }
  const { processConfiguredSmtpAuthEmail } = await import("./smtp-worker.ts");
  await processConfiguredSmtpAuthEmail();
}
