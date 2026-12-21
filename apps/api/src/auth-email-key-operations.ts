import { z } from "zod";
import { one, rows, type DB } from "./db.ts";
import {
  authEmailKeyDirectory,
  loadAuthEmailPrivateKey,
} from "./auth-email-keys.ts";

/** Owner-context tooling only, inside a transaction. The settings lock fences
 * concurrent rotations. Existing handoffs keep their immutable key references;
 * no key/public record or queued ciphertext is deleted or rewritten. */
export async function activateAuthEmailKey(
  db: DB,
  input: unknown,
  directory = authEmailKeyDirectory(),
) {
  const v = z
    .object({ keyId: z.uuid(), expectedKeyId: z.uuid() })
    .strict()
    .parse(input);
  const candidate = await loadAuthEmailPrivateKey(v.keyId, directory);
  const algorithm = candidate.getAlgorithmInfo();
  if (
    !algorithm.algorithm.startsWith("rsa") ||
    (algorithm.bits ?? 0) < 3072 ||
    (algorithm.bits ?? 0) > 4096
  )
    throw Error("Auth email rotation requires a supported RSA key");
  await candidate.verifyPrimaryKey();
  await candidate.getEncryptionKey();
  const cfg = await one(
    db,
    "select key_id,provider,provider_scope,enabled from private.auth_email_settings where singleton for update",
  );
  if (
    !cfg ||
    cfg.provider !== "mailpit" ||
    cfg.provider_scope !== "local-auth-v1"
  )
    throw Error("Local Auth email configuration required");
  const receipt = await one(
    db,
    "select previous_key_id,new_key_id from private.auth_email_key_rotations where new_key_id=$1",
    [v.keyId],
  );
  if (receipt) {
    const match = await one(
      db,
      "select public_key=extensions.dearmor($2) ok from private.auth_email_keys where id=$1",
      [v.keyId, candidate.toPublic().armor()],
    );
    if (
      cfg.key_id !== v.keyId ||
      receipt.previous_key_id !== v.expectedKeyId ||
      !match?.ok
    )
      throw Error("Auth email rotation no longer matches current state");
    return {
      keyId: v.keyId,
      previousKeyId: receipt.previous_key_id,
      replayed: true,
    };
  }
  if (cfg.key_id !== v.expectedKeyId || cfg.key_id === v.keyId)
    throw Error(
      "Auth email key changed; inspect current state before activation",
    );
  const current = await loadAuthEmailPrivateKey(cfg.key_id, directory);
  const match = await one(
    db,
    "select public_key=extensions.dearmor($2) ok from private.auth_email_keys where id=$1",
    [cfg.key_id, current.toPublic().armor()],
  );
  if (!match?.ok)
    throw Error(
      "Current Auth email key does not match its registered public key",
    );
  if (
    await one(
      db,
      "select id from private.auth_email_keys where id=$1 or public_key=extensions.dearmor($2)",
      [v.keyId, candidate.toPublic().armor()],
    )
  )
    throw Error("Auth email key is already registered");
  await db.query(
    "insert into private.auth_email_keys(id,public_key) values($1,extensions.dearmor($2))",
    [v.keyId, candidate.toPublic().armor()],
  );
  await db.query(
    "update private.auth_email_settings set key_id=$1 where singleton",
    [v.keyId],
  );
  await db.query(
    "insert into private.auth_email_key_rotations(previous_key_id,new_key_id) values($1,$2)",
    [cfg.key_id, v.keyId],
  );
  return { keyId: v.keyId, previousKeyId: cfg.key_id, replayed: false };
}
export async function authEmailKeyInventory(db: DB) {
  return rows(
    db,
    `select k.id,k.created_at,coalesce(s.key_id=k.id,false) active,
  (select count(*)::int from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id where j.key_id=k.id and d.ciphertext is not null) encrypted_deliveries,
  (select max(j.expires_at) from private.auth_email_jobs j join private.auth_email_deliveries d on d.job_id=j.id where j.key_id=k.id and d.ciphertext is not null) latest_payload_expiry,
  r.created_at activated_at from private.auth_email_keys k left join private.auth_email_settings s on s.singleton left join private.auth_email_key_rotations r on r.new_key_id=k.id order by k.created_at,k.id`,
  );
}
