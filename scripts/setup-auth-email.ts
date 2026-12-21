import { pool, one, transaction } from "../apps/api/src/db.ts";
import {
  authEmailKeyDirectory,
  prepareAuthEmailKey,
  loadAuthEmailPrivateKey,
} from "../apps/api/src/auth-email-keys.ts";
try {
  if (process.env.PITCHSIDE_DB_CONTEXT !== "admin")
    throw Error("Administrative local setup context required");
  const directory = authEmailKeyDirectory();
  const existing = await one(
    pool,
    "select key_id,provider,provider_scope from private.auth_email_settings where singleton",
  );
  if (existing) {
    const k = await loadAuthEmailPrivateKey(existing.key_id, directory);
    const match = await one(
      pool,
      "select public_key=extensions.dearmor($2) ok from private.auth_email_keys where id=$1",
      [existing.key_id, k.toPublic().armor()],
    );
    if (
      !match?.ok ||
      existing.provider !== "mailpit" ||
      existing.provider_scope !== "local-auth-v1"
    )
      throw Error(
        "Existing Auth email configuration needs explicit recovery; not replaced",
      );
    console.log("Existing local Auth email key and provider verified");
  } else {
    const { keyId: id } = await prepareAuthEmailKey(directory);
    const k = await loadAuthEmailPrivateKey(id, directory);
    await transaction(async (db) => {
      await db.query(
        "insert into private.auth_email_keys(id,public_key) values($1,extensions.dearmor($2))",
        [id, k.toPublic().armor()],
      );
      await db.query(
        "insert into private.auth_email_settings(singleton,enabled,key_id,provider,provider_scope) values(true,true,$1,'mailpit','local-auth-v1')",
        [id],
      );
    });
    console.log(
      "Local Auth email public key registered; private key stays in ignored local file",
    );
  }
} finally {
  await pool.end();
}
