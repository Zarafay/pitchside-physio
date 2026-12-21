import { isVercel } from "./runtime-config.ts";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { generateKey, readPrivateKey } from "openpgp";
import { z } from "zod";

export const authEmailKeyDirectory = () =>
  path.resolve(process.env.AUTH_EMAIL_KEY_DIR || ".local/auth-email-keys");
export class AuthEmailKeyUnavailable extends Error {
  constructor() {
    super("Auth email decryption key unavailable");
  }
}
async function privateDirectory(directory: string) {
  const stat = await fs.lstat(directory);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new AuthEmailKeyUnavailable();
}
/** Open once without following a final symlink, then inspect/read that same
 * descriptor. No paths, key bytes or underlying filesystem errors escape. */
export async function loadAuthEmailPrivateKey(
  id: string,
  directory = authEmailKeyDirectory(),
) {
  let file;
  try {
    z.uuid().parse(id);
    if (isVercel) {
      // Key by database UUID so rotation can retain outstanding encrypted jobs.
      const keys = JSON.parse(process.env.AUTH_EMAIL_KEYS_JSON || "{}");
      const armoredKey = keys[id];
      if (
        typeof armoredKey !== "string" ||
        Buffer.byteLength(armoredKey) > 32768
      )
        throw new AuthEmailKeyUnavailable();
      const key = await readPrivateKey({ armoredKey });
      if (!key.isDecrypted()) throw new AuthEmailKeyUnavailable();
      return key;
    }
    await privateDirectory(directory);
    file = await fs.open(
      path.join(directory, id + ".asc"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 32768 ||
      (process.getuid && stat.uid !== process.getuid())
    )
      throw new AuthEmailKeyUnavailable();
    const buffer = Buffer.alloc(32769);
    let size = 0;
    while (size < buffer.length) {
      const r = await file.read(buffer, size, buffer.length - size, null);
      if (!r.bytesRead) break;
      size += r.bytesRead;
    }
    if (size > 32768) throw new AuthEmailKeyUnavailable();
    const key = await readPrivateKey({
      armoredKey: buffer.subarray(0, size).toString("utf8"),
    });
    if (!key.isDecrypted()) throw new AuthEmailKeyUnavailable();
    return key;
  } catch {
    throw new AuthEmailKeyUnavailable();
  } finally {
    await file?.close();
  }
}
/** Preparation never changes the database or overwrites an existing key. A
 * failed/uncertain activation leaves the prepared file available for retry. */
export async function prepareAuthEmailKey(directory = authEmailKeyDirectory()) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await privateDirectory(directory);
  const id = randomUUID();
  const key = await generateKey({
    type: "rsa",
    rsaBits: 3072,
    userIDs: [{ name: "Pitchside local Auth email" }],
    format: "armored",
  });
  const file = await fs.open(
    path.join(directory, id + ".asc"),
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await file.writeFile(key.privateKey, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  const dir = await fs.open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
  const verified = await loadAuthEmailPrivateKey(id, directory);
  if (verified.toPublic().armor() !== key.publicKey)
    throw new AuthEmailKeyUnavailable();
  return { keyId: id, fingerprint: verified.getFingerprint() };
}
