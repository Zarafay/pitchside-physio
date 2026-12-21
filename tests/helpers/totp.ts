import { createHmac } from "node:crypto";
import type { createAuthClient } from "../../apps/api/src/auth.ts";

// Generate after the challenge round trip. Retry only an invalid code that
// crossed a time-step boundary; configuration/auth failures must remain failures.
export async function verifyFixtureTotp(
  mfa: Pick<
    ReturnType<typeof createAuthClient>["auth"]["mfa"],
    "challenge" | "verify"
  >,
  factorId: string,
  secret: string,
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const challenge = await mfa.challenge({ factorId });
    if (challenge.error) throw challenge.error;
    const issuedAt = Date.now();
    const result = await mfa.verify({
      factorId,
      challengeId: challenge.data.id,
      code: totp(secret, issuedAt),
    });
    if (!result.error) return result.data;
    if (
      attempt === 1 ||
      result.error.code !== "mfa_verification_failed" ||
      Math.floor(issuedAt / 30_000) === Math.floor(Date.now() / 30_000)
    )
      throw result.error;
  }
  throw new Error("Fixture MFA verification did not complete");
}

export function totp(secret: string, now = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.toUpperCase().replace(/=+$/, "")]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(
    (bits.match(/.{8}/g) || []).map((b) => parseInt(b, 2)),
  );
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30000)));
  const mac = createHmac("sha1", key).update(counter).digest(),
    offset = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(
    6,
    "0",
  );
}
